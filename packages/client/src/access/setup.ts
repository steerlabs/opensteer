import {
  type AccessDecision,
  type DeviceFeature,
  deviceReachRule,
  deviceThingDecision,
  desktopAppKey,
  allTools,
  limitedTools,
  type RuledDevice,
  type DevicePlatform,
  type DeviceId,
} from "@opensteer/core";
import {
  accessTargetKey,
  accessChangeTarget,
  type AccessDeviceView,
  type AccessView,
  type AccessChange,
  type DeviceInitialAccess,
  type AgentConnection,
} from "@opensteer/protocol";
import { deviceKind } from "./devices.js";
import { accessCopy as words } from "./copy.js";
import { pluginSourceTarget, underWholePlugin } from "./plugins.js";

/** A device as setup shows it before it joins, with everything as the first choice leaves it. */
export function setupAccessDraft(input: {
  deviceId: DeviceId;
  name: string;
  platform: DevicePlatform;
  main: boolean;
  /** What a phone has of its own that can be chosen now, in the order it is shown. */
  features?: readonly DeviceFeature[];
}): AccessView {
  const { deviceId, name, platform, main } = input;
  const phone = platform === "ios" || platform === "android";
  const canAllowAll = platform === "macos";
  return {
    devices: [
      {
        deviceId,
        name,
        platform,
        main,
        access: "allow",
        changed: 0,
        revision: "setup",
        apps: phone
          ? null
          : { canAllowAll, rule: canAllowAll ? "allow" : "ask", own: null, set: [] },
        files: phone
          ? null
          : { alwaysOn: main, rule: "allow", own: null, folders: [], runTasks: true },
        features: (input.features ?? []).map((kind) => ({
          kind,
          decision: kind === "screen" ? "ask" : "allow",
          own: null,
          tools: allTools,
          offers: [],
          system: null,
        })),
        agents: [],
      },
    ],
    plugins: [],
  };
}

/** A setup draft and the mock Home both start with the saved choices and resolve them through core. */
export function previewAccessChange(view: AccessView, change: AccessChange): AccessView {
  const target = accessChangeTarget(change);
  const reset = change.kind === "device" && change.reset;
  const devices = view.devices.map((device) => {
    if (change.kind === "plugin" || change.deviceId !== device.deviceId) return device;
    const access = change.kind === "device" ? change.access : device.access;
    const apps = change.kind === "apps" ? change.rule : reset ? null : (device.apps?.own ?? null);
    const files =
      change.kind === "files" ? change.rule : reset ? null : (device.files?.own ?? null);
    const rules: RuledDevice = {
      off: access === "none",
      rules: {
        preset: access === "ask" ? "ask" : "allow",
        ...(apps ? { apps } : {}),
        ...(files ? { files } : {}),
      },
    };
    let set = reset ? [] : (device.apps?.set ?? []);
    if (change.kind === "app") {
      set = set.filter((row) => desktopAppKey(row.app) !== desktopAppKey(change.app));
      if (change.rule) set.push({ app: change.app, rule: change.rule });
    }
    const features = device.features.map((feature) => {
      const match = change.kind === feature.kind;
      const own = match && change.rule !== undefined ? change.rule : reset ? null : feature.own;
      const tools = match && change.tools ? change.tools : reset ? allTools : feature.tools;
      const kind = feature.kind === "screen" ? "shared-input" : "plugin";
      return { ...feature, own, tools, decision: deviceThingDecision(rules, kind, own) };
    });
    return {
      ...device,
      access,
      apps: device.apps
        ? { ...device.apps, own: apps, set, rule: deviceReachRule(rules, "apps") }
        : null,
      features,
      changed:
        Number(!!apps) +
        Number(!!files) +
        set.length +
        features.filter(({ own, tools }) => own !== null || tools.kind !== "all").length,
      files: device.files
        ? {
            ...device.files,
            own: files,
            rule: device.files.alwaysOn ? ("allow" as const) : deviceReachRule(rules, "files"),
            ...(change.kind === "files"
              ? {
                  folders: change.folders ?? device.files.folders,
                  runTasks: change.runTasks ?? device.files.runTasks,
                }
              : {}),
          }
        : null,
    };
  });
  const plugins = view.plugins.map((plugin) => {
    const whole =
      change.kind === "plugin" &&
      change.pluginId === plugin.pluginId &&
      change.source.kind === "plugin"
        ? change
        : null;
    const limit = whole?.tools ?? plugin.limit;
    return {
      ...plugin,
      limit,
      sources: plugin.sources.map((item) => {
        const { source } = item;
        const on =
          source.kind === "device"
            ? (devices.find(({ deviceId }) => deviceId === source.deviceId)?.access ?? item.device)
            : item.device;
        if (whole && source.kind === "device")
          return {
            ...item,
            ...(whole.rule ? underWholePlugin(item, whole.rule) : {}),
            tools: whole.tools ?? item.tools,
          };
        const match =
          change.kind === "plugin" &&
          accessTargetKey(pluginSourceTarget(plugin, item)) === accessTargetKey(target);
        const cleared = reset && source.kind === "device" && source.deviceId === change.deviceId;
        const own = match && change.rule !== undefined ? change.rule : cleared ? null : item.own;
        const chosen = match && change.tools ? change.tools : cleared ? allTools : null;
        const tools = !chosen
          ? item.tools
          : source.kind === "device"
            ? limitedTools(limit, chosen, item.offers ?? [])
            : chosen;
        // Without a choice of its own it follows the stricter of the plugin's and the computer's.
        const decision: AccessDecision =
          on === "none"
            ? "refuse"
            : (own ??
              (item.device === "none" ||
              (cleared && item.own !== null) ||
              (on === "ask" && item.decision === "allow")
                ? "ask"
                : item.decision));
        return { ...item, own, tools, decision, device: on };
      }),
    };
  });
  return { devices, plugins };
}

export function setupAccessView(
  device: AccessDeviceView,
  mainName: string,
  agents: readonly AgentConnection[] = [],
) {
  const { main, name, access, deviceId } = device;
  const kind = deviceKind(device.platform);
  const off = access === "none";
  const names = agents
    .filter(
      (a) =>
        !a.revokedAt &&
        a.grant?.scope === "everything" &&
        (a.state === undefined || a.state === "active" || a.state === "paused"),
    )
    .map((a) => a.label);
  const choices = words.presets(main).map((choice) => ({
    ...choice,
    note:
      choice.value === "ask"
        ? words.ask
        : choice.value === "none"
          ? words.setupNone(kind)
          : words.setupFull(
              kind,
              !device.apps ? "phone" : device.files && !main ? "files" : "apps",
            ),
    change: { kind: "device", deviceId, access: choice.value } satisfies AccessChange,
  }));
  return {
    title: words.setup(main, name),
    note: words.setupNote(main, mainName),
    value: access,
    choices,
    customize: off ? null : words.customize(device.changed),
    agents: off || !names.length ? null : words.setupAgents(names, kind),
    confirm: words.setupConfirm(main, kind),
  };
}

/** Rebind the draft to the device the Home enrolled. Apply exceptions before enabling the device. */
export function setupAccessChanges(device: AccessDeviceView, deviceId = device.deviceId) {
  const changes: AccessChange[] = [];
  const { apps, files, access } = device;
  if (apps?.own) changes.push({ kind: "apps", deviceId, rule: apps.own });
  for (const { app, rule } of apps?.set ?? []) changes.push({ kind: "app", deviceId, app, rule });
  for (const { kind, own, tools } of device.features)
    if (own !== null || tools.kind !== "all")
      changes.push({ kind, deviceId, rule: own, ...(tools.kind === "all" ? {} : { tools }) });
  // Tasks can run here only beside all files and commands, so only then is that chosen, on or off.
  const tasks = files?.rule === "allow";
  if (files && !files.alwaysOn && (files.own || files.folders.length || tasks)) {
    changes.push({
      kind: "files",
      deviceId,
      rule: files.own,
      folders: files.folders,
      ...(tasks ? { runTasks: files.runTasks } : {}),
    });
  }
  changes.push({ kind: "device", deviceId, access });
  return changes;
}

/**
 * The app and file choices the Home holds on a computer set up again that the draft's `changes`
 * don't set, each cleared to follow what is above it: for those the draft is the whole answer. Its
 * plugins' choices stay, as setup doesn't show them. One change per choice, never a reset, which
 * would open everything under a computer that is on until the draft's choices were saved again.
 */
export function setupClears(
  current: AccessView,
  changes: readonly AccessChange[],
  deviceId: DeviceId,
): AccessChange[] {
  const device = current.devices.find((d) => d.deviceId === deviceId);
  if (!device) return [];
  const clears: AccessChange[] = [];
  const { apps, files } = device;
  if (apps?.own) clears.push({ kind: "apps", deviceId, rule: null });
  for (const { app } of apps?.set ?? []) clears.push({ kind: "app", deviceId, app, rule: null });
  if (files && !files.alwaysOn && (files.own || files.folders.length))
    clears.push({ kind: "files", deviceId, rule: null, folders: [] });
  const set = new Set(changes.map((change) => accessTargetKey(accessChangeTarget(change))));
  return clears.filter((clear) => !set.has(accessTargetKey(accessChangeTarget(clear))));
}

const accessRank = { none: 0, ask: 1, allow: 2 } as const;
const reachRank = { refuse: 0, selected: 1, ask: 2, allow: 3 } as const;

/**
 * The order to save `changes` to a device one at a time, so a sequence that stops after any save
 * leaves nothing on it more open than both before and as chosen. Everything on a device is decided
 * from the top down, each level no more open where what is above it is narrower: the device's
 * access, then its rule for apps or for files, then each thing's own choice. So what narrows goes
 * first, from the top; each thing's own choice next, once nothing above it is more open than
 * either side; what widens last.
 */
export function setupSaveOrder(
  current: AccessView,
  changes: readonly AccessChange[],
  deviceId: DeviceId,
): AccessChange[] {
  const before = current.devices.find((d) => d.deviceId === deviceId);
  if (!before) return [...changes];
  const access = changes.findLast((change) => change.kind === "device")?.access ?? before.access;
  const narrows = accessRank[access] < accessRank[before.access];
  // The device's access while its apps and files rules are saved.
  const preset = narrows ? access : before.access;
  const reach = (rule: keyof typeof reachRank | null) =>
    preset === "none" ? 0 : reachRank[rule ?? preset];
  const first: AccessChange[] = [];
  const rules: AccessChange[] = [];
  const own: AccessChange[] = [];
  const widen: AccessChange[] = [];
  const last: AccessChange[] = [];
  for (const change of changes) {
    if (change.kind === "device") (narrows ? first : last).push(change);
    else if (change.kind === "apps" || change.kind === "files")
      (reach(change.rule) < reach(before[change.kind]?.own ?? null) ? rules : widen).push(change);
    else own.push(change);
  }
  return [...first, ...rules, ...own, ...widen, ...last];
}

/** A partial setup must not leave the device open while narrower choices are still being saved. */
export function setupEnrollmentAccess(device: AccessDeviceView): DeviceInitialAccess {
  return {
    use: device.main,
    browser: !!device.files,
    apps: !!device.apps || device.features.length > 0,
    files: device.main,
    commands: device.main,
    agents: device.main,
  };
}
