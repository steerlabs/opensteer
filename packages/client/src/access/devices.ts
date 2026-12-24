import {
  deviceFeaturePermission,
  devicePermissionsOff,
  deviceThingDecision,
  permissionIsOff,
  toolScopeWithin,
  type AccessDecision,
  type DeviceFeature,
  type DevicePermissionKey,
  type DevicePermissionsMap,
  type DevicePermissionState,
  type ToolScope,
} from "@opensteer/core";
import type {
  AccessChange,
  AccessDeviceFeatureView,
  AccessDeviceView,
  AccessView,
} from "@opensteer/protocol";
import {
  allowFoldersFrom,
  appsPermissions,
  filesPermissions,
  fullDiskAccessMeans,
  macBlocksFolders,
  turnOnFrom,
} from "../host/device-permissions.js";
import { accessCopy as words } from "./copy.js";
import { computerUseView } from "./computer-use.js";
import { filesView } from "./files.js";
import { limitsTools, toolPickerView, toolsSummary } from "./tools.js";
import type { AccessDestination } from "./destinations.js";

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

/** The plugins with a choice of their own on a device, which resetting the device clears too. */
export function pluginsSetOn({ plugins }: Pick<AccessView, "plugins">, deviceId: string): string[] {
  return plugins
    .filter(({ limit, sources }) =>
      sources.some(
        ({ own, source, tools }) =>
          source.kind === "device" &&
          source.deviceId === deviceId &&
          (own !== null || !toolScopeWithin(limit, tools)),
      ),
    )
    .map(({ name }) => name);
}

/**
 * What a reset changes on a device, a line each, and how many things that is. A choice that says
 * what the device says anyway is none of them, such as an Always allow under Full access. A
 * plugin's counts whatever it says: what it goes back to is that plugin's own rule.
 */
function resetsHere(
  { access, apps, features, files }: AccessDeviceView,
  plugins: readonly string[],
) {
  if (access === "none") return null;
  const asks = (rule: string) => (rule === "allow" && !apps?.canAllowAll ? "ask" : rule);
  const set = apps?.set.filter(({ rule }) => rule !== asks(access)) ?? [];
  const lines = [
    apps?.own && asks(apps.own) !== asks(access) ? words.computerUse : null,
    set.length ? words.resetApps(set.map(({ app }) => app.displayName)) : null,
    files?.own && !files.alwaysOn && files.own !== access ? words.filesTitle : null,
    ...features.map(({ decision, kind, tools }) => {
      const without = deviceThingDecision(
        { off: false, rules: { preset: access } },
        kind === "screen" ? "shared-input" : "plugin",
        null,
      );
      return decision !== without || tools.kind !== "all" ? words.features[kind] : null;
    }),
    plugins.length ? words.resetPlugins(plugins) : null,
  ].filter((line) => line !== null);
  // One line names all the apps, and one all the plugins.
  const count = lines.length + Math.max(0, set.length - 1) + Math.max(0, plugins.length - 1);
  return { count, lines };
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
  const { deviceId, name, main, access } = device;
  const plugins = pluginsSetOn(view, deviceId);
  const resets = resetsHere(device, plugins);
  const kind = deviceKind(device.platform);
  const off = access === "none";
  const phone = kind === words.phone || kind === words.iphone;
  const cloud = device.platform === "cloud" || (main && !device.apps && !phone);
  const preset = cloud
    ? null
    : {
        value: access,
        choices: words.presets(main).map((choice) => ({
          ...choice,
          change: { kind: "device", deviceId, access: choice.value } satisfies AccessChange,
        })),
        // Without access nothing differs, but what was chosen is kept.
        note: words.presetNote(access, resets?.count ?? device.changed + plugins.length, kind),
        reset:
          access !== "none" && resets?.count
            ? {
                label: words.reset(resets.count),
                title: words.resetTitle(name),
                /** All that it puts back, for the person to see before it does. */
                lines: [words.resetTo(access), ...resets.lines],
                confirm: words.resetConfirm,
                change: { kind: "device", deviceId, access, reset: true } satisfies AccessChange,
              }
            : null,
      };
  const here = options.here === deviceId;
  const permissions = off || options.setup ? null : options.permissions;
  const rows: DeviceAccessRow[] = [];
  if (!cloud && device.apps) {
    const { title, detail, summary, rule } = computerUseView(device);
    const wanted = rule === "refuse" ? [] : devicePermissionsOff(permissions, appsPermissions);
    const cannot = here ? options.computerUseOff : null;
    rows.push({
      id: "apps",
      title,
      summary: cannot || (wanted.length && !here) ? words.off : summary,
      detail: cannot ?? (wanted.length && !here ? turnOnFrom(name) : detail),
      destination: { page: "apps", deviceId, focus: null },
      turnOn: !cannot && here && wanted.length ? wanted : null,
    });
  }
  const files = filesView(device, view.devices.find((item) => item.main)?.name, options.home);
  if (files) {
    // Files and commands work without it, so the row says what is lost and stays as it is.
    const blocked =
      files.rule !== "refuse" && devicePermissionsOff(permissions, filesPermissions).length > 0;
    rows.push({
      id: "files",
      title: files.title,
      summary: files.summary,
      detail: !blocked
        ? files.detail
        : here
          ? `${macBlocksFolders} until you turn on Full Disk Access. ${fullDiskAccessMeans}`
          : `${macBlocksFolders}. ${allowFoldersFrom(name)}`,
      destination: device.files?.alwaysOn ? null : { page: "files", deviceId },
      turnOn: blocked && here ? filesPermissions : null,
    });
  }
  if (!phone && !options.setup) {
    const count = view.plugins.filter((plugin) =>
      plugin.sources.some(({ source }) => source.kind === "device" && source.deviceId === deviceId),
    ).length;
    rows.push({
      id: "plugins",
      title: words.pluginsOn(kind),
      detail: null,
      summary: count ? String(count) : words.none,
      destination: { page: "plugins", deviceId },
      turnOn: null,
    });
  }
  return {
    title: name,
    detail: main ? words.mainNote : here ? words.thisDevice(kind) : null,
    phone,
    cloud,
    main,
    preset,
    rows,
    features: device.features.map((feature) =>
      deviceFeatureView(device, feature, { here, setup: options.setup }),
    ),
    /** Its app serves what it has, and iOS stops the app once it is out of sight. */
    featuresNote:
      !off && device.features.some(({ kind }) => kind !== "screen")
        ? words.whileOpen(device.features.some(({ kind }) => kind === "screen"))
        : null,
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

/**
 * What its person can do on the phone itself about what its system keeps from agents: have it ask
 * (once, the first time), pick more to share, or open its Settings, where every other change is.
 */
export interface PhoneRemedy {
  readonly act: "ask" | "choose" | "settings";
  readonly label: string;
}
export function phoneRemedy(
  kind: DeviceFeature,
  system: DevicePermissionState | null,
): PhoneRemedy | null {
  const { phoneRemedy: labels } = words;
  if (system === "granted") return null;
  if (system === null || system === "requestable") return { act: "ask", label: labels.ask };
  if (system === "limited" && (kind === "photos" || kind === "contacts"))
    return { act: "choose", label: labels[kind] };
  return { act: "settings", label: labels.settings };
}

/** The mark each wears, as `integrationMark` names it. */
const featureIcons: Readonly<Record<DeviceFeature, string>> = {
  screen: "iphone-screen",
  photos: "iphone-photos",
  location: "iphone-location",
  calendar: "apple-calendar",
  contacts: "apple-contacts",
  reminders: "apple-reminders",
};

/** One thing a phone has of its own, chosen in place: whether agents may use it, and how much. */
export function deviceFeatureView(
  device: Pick<AccessDeviceView, "deviceId" | "name" | "access">,
  feature: AccessDeviceFeatureView,
  options: { here?: boolean; setup?: boolean | undefined } = {},
) {
  const { kind, offers, system } = feature;
  const { deviceId } = device;
  const off = device.access === "none";
  const decision: AccessDecision = off ? "refuse" : feature.decision;
  const permission = deviceFeaturePermission[kind];
  const used = decision !== "refuse" && permission !== null && !options.setup;
  const blocked = used && (system === null || permissionIsOff(system));
  const tooled = { name: words.features[kind], tools: offers };
  const limited: Partial<Record<DeviceFeature, string>> = words.limitedOnPhone;
  // A screen asks first on every device, so one that doesn't looks no different from the rest.
  const detail = !used
    ? kind === "screen" && decision === "allow" && feature.own !== null
      ? words.screenChosen
      : null
    : blocked
      ? !options.here
        ? words.turnOnAtPhone(device.name)
        : system === "denied"
          ? words.offOnPhone
          : words.notAskedOnPhone
      : system === "limited"
        ? (limited[kind] ?? null)
        : system === "write-only"
          ? words.writeOnlyOnPhone
          : limitsTools(tooled, feature.tools)
            ? toolsSummary(tooled, feature.tools)
            : null;
  return {
    kind,
    icon: featureIcons[kind],
    title: words.features[kind],
    detail,
    decision,
    summary: off ? words.preset.none : words.rule[decision],
    choices: off ? [] : words.decisions,
    /** The screen is never lent by the device's own choice, so asking is what it goes back to. */
    change: (rule: AccessDecision): AccessChange => ({
      kind,
      deviceId,
      rule: rule === (kind === "screen" ? "ask" : device.access) ? null : rule,
    }),
    /** iOS keeps it from agents, whatever is chosen here. */
    blocked,
    /** Only on the phone itself: iOS asks nowhere else. */
    remedy: used && options.here ? phoneRemedy(kind, system) : null,
    /** Null where there is nothing to pick: a screen is used whole. */
    picker: used && offers.length > 1 ? toolPickerView(tooled, feature.tools) : null,
    changeTools: (tools: ToolScope): AccessChange => ({ kind, deviceId, tools }),
  };
}
export type DeviceFeatureRow = ReturnType<typeof deviceFeatureView>;
