import type { IntegrationDefinitionSummaryView } from "@opensteer/integration-core/adapter";
import {
  deviceReachRule,
  deviceThingDecision,
  desktopAppKey,
  allTools,
  type RuledDevice,
  type DevicePlatform,
  type DeviceId,
} from "@opensteer/core";
import {
  accessTargetKey,
  accessChangeTarget,
  type AccessDeviceView,
  type AccessPluginView,
  type AccessView,
  type AccessChange,
  type DeviceInitialAccess,
  type AgentConnection,
} from "@opensteer/protocol";
import { deviceKind } from "./devices.js";
import { accessCopy as words } from "./copy.js";
import { pluginSourceTarget } from "./plugins.js";

/** A local device, before enrollment. The caller supplies its temporary ID and supported plugins. */
/** The plugins a kind of device brings, before any such device was added: what the Home's catalog
 * says of them, with the titles a listed one already has. */
export function catalogDevicePlugins(
  catalog: readonly { readonly definition: IntegrationDefinitionSummaryView }[],
  ids: readonly string[],
  view: AccessView,
): Pick<AccessPluginView, "name" | "icon" | "tools" | "pluginId">[] {
  return ids.flatMap((pluginId) => {
    const definition = catalog.find((entry) => entry.definition.id === pluginId)?.definition;
    if (!definition?.computerApp) return [];
    const listed = view.plugins.find((p) => p.fromDevice && p.pluginId === pluginId);
    return [
      {
        pluginId,
        name: definition.name,
        icon: definition.icon ?? null,
        tools: definition.computerApp.operations.map((operation) => ({
          name: operation.name,
          readOnly: operation.effect === "read",
          title:
            listed?.tools?.find((t) => t.name === operation.name)?.title ??
            operation.name.replaceAll("_", " ").replace(/^./u, (c) => c.toUpperCase()),
        })),
      },
    ];
  });
}

export function setupAccessDraft(input: {
  deviceId: DeviceId;
  name: string;
  platform: DevicePlatform;
  main: boolean;
  plugins?: readonly Pick<AccessPluginView, "name" | "icon" | "tools" | "pluginId">[];
  screen?: boolean;
}): AccessView {
  const { deviceId, name, platform, main } = input;
  const phone = platform === "ios" || platform === "android";
  const canAllowAll = platform === "macos";
  const plugins = (input.plugins ?? []).map((plugin): AccessPluginView => ({
    ...plugin,
    fromDevice: true,
    revision: "setup",
    sources: [
      {
        source: { kind: "device", deviceId },
        name,
        grantTarget: null,
        decision: "allow",
        own: null,
        tools: allTools,
        agents: [],
        needs: null,
      },
    ],
  }));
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
        screen: phone && input.screen ? { decision: "ask", own: null } : null,
        plugins: plugins.map((p) => p.pluginId),
        needs: null,
        agents: [],
      },
    ],
    plugins,
  };
}

function belongs(change: AccessChange, id: string) {
  return change.kind === "plugin"
    ? change.source.kind === "device" && change.source.deviceId === id
    : change.deviceId === id;
}

/** A setup draft and the mock Home both start with the saved choices and resolve them through core. */
export function previewAccessChange(view: AccessView, change: AccessChange): AccessView {
  const target = accessChangeTarget(change);
  const reset = change.kind === "device" && change.reset;
  const updated = view.devices.map((device) => {
    if (!belongs(change, device.deviceId)) return device;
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
    const screen =
      change.kind === "screen" ? change.rule : reset ? null : (device.screen?.own ?? null);
    return {
      ...device,
      access,
      apps: device.apps
        ? { ...device.apps, own: apps, set, rule: deviceReachRule(rules, "apps") }
        : null,
      screen: device.screen
        ? { own: screen, decision: deviceThingDecision(rules, "shared-input", screen) }
        : null,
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
  const plugins = view.plugins.map((plugin) => ({
    ...plugin,
    sources: plugin.sources.map((item) => {
      const source = item.source;
      const device =
        source.kind === "device" ? updated.find((d) => d.deviceId === source.deviceId) : null;
      const match =
        change.kind === "plugin" &&
        accessTargetKey(pluginSourceTarget(plugin, item)) === accessTargetKey(target);
      const clear = reset && device?.deviceId === change.deviceId;
      if (!match && !clear && (!device || !belongs(change, device.deviceId))) return item;
      const own = match && change.rule !== undefined ? change.rule : clear ? null : item.own;
      const tools = match && change.tools ? change.tools : clear ? allTools : item.tools;
      const decision = device
        ? deviceThingDecision(
            {
              off: device.access === "none",
              rules: { preset: device.access === "ask" ? "ask" : "allow" },
            },
            "plugin",
            own,
          )
        : (own ?? plugin.sources.find((s) => s.source.kind === "plugin")?.decision ?? "ask");
      return { ...item, decision, own, tools };
    }),
  }));
  const devices = updated.map((device) => {
    if (!belongs(change, device.deviceId)) return device;
    const changed =
      Number(!!device.apps?.own) +
      Number(!!device.files?.own) +
      Number(!!device.screen?.own) +
      (device.apps?.set.length ?? 0) +
      plugins.reduce(
        (n, p) =>
          n +
          p.sources.filter(
            (s) =>
              s.source.kind === "device" &&
              s.source.deviceId === device.deviceId &&
              (s.own !== null || s.tools.kind !== "all"),
          ).length,
        0,
      );
    return { ...device, changed };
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
          : words.setupFull(kind, !!device.files && !main),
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
export function setupAccessChanges(
  view: AccessView,
  device: AccessDeviceView,
  deviceId = device.deviceId,
) {
  const changes: AccessChange[] = [];
  const { apps, screen, files, access } = device;
  if (apps?.own) changes.push({ kind: "apps", deviceId, rule: apps.own });
  for (const { app, rule } of apps?.set ?? []) changes.push({ kind: "app", deviceId, app, rule });
  if (screen?.own) changes.push({ kind: "screen", deviceId, rule: screen.own });
  if (files && !files.alwaysOn && (files.own || files.folders.length || files.runTasks)) {
    changes.push({
      kind: "files",
      deviceId,
      rule: files.own,
      folders: files.folders,
      runTasks: files.runTasks,
    });
  }
  for (const plugin of view.plugins) {
    for (const item of plugin.sources) {
      if (
        item.source.kind !== "device" ||
        item.source.deviceId !== device.deviceId ||
        (item.own === null && item.tools.kind === "all")
      )
        continue;
      changes.push({
        kind: "plugin",
        pluginId: plugin.pluginId,
        source: { kind: "device", deviceId },
        rule: item.own,
        tools: item.tools,
      });
    }
  }
  changes.push({ kind: "device", deviceId, access });
  return changes;
}

/**
 * What the Home holds on a device set up again that the draft's `changes` don't set, each cleared
 * to follow what is above it: the draft is the whole answer. One change per choice, so a device
 * that can't be off is never reset, which would open everything under it until the draft's
 * choices were saved again.
 */
export function setupClears(
  current: AccessView,
  changes: readonly AccessChange[],
  deviceId: DeviceId,
): AccessChange[] {
  const device = current.devices.find((d) => d.deviceId === deviceId);
  if (!device) return [];
  const clears: AccessChange[] = [];
  const { apps, screen, files } = device;
  if (apps?.own) clears.push({ kind: "apps", deviceId, rule: null });
  for (const { app } of apps?.set ?? []) clears.push({ kind: "app", deviceId, app, rule: null });
  if (screen?.own) clears.push({ kind: "screen", deviceId, rule: null });
  if (files && !files.alwaysOn && (files.own || files.folders.length))
    clears.push({ kind: "files", deviceId, rule: null, folders: [] });
  for (const plugin of current.plugins) {
    for (const item of plugin.sources) {
      if (
        item.source.kind !== "device" ||
        item.source.deviceId !== deviceId ||
        (item.own === null && item.tools.kind === "all")
      )
        continue;
      clears.push({
        kind: "plugin",
        pluginId: plugin.pluginId,
        source: { kind: "device", deviceId },
        rule: null,
        tools: allTools,
      });
    }
  }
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
    apps: !!device.apps || !!device.screen,
    files: device.main,
    commands: device.main,
    agents: device.main,
  };
}
