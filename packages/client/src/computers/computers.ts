import type { EnvironmentSummary } from "../host/client.js";
import { machineSelfRunnerId, deviceReasonLabel } from "../host/device-projection.js";
import type { IntegrationDefinitionSummaryView } from "@opensteer/integration-core";
import type {
  DeviceConnectedNotice,
  MachineSummary,
  RunnerDevicePlatform,
} from "@opensteer/protocol";
import { formatRelativeTime } from "../host/thread-list-model.js";
import { computerAppRows } from "../integrations/computer-apps.js";
import { computerUseView, phoneUseView } from "../integrations/computer-use.js";
import { hasAndroidScreen, phoneHasApp, phoneScreenStatus } from "../integrations/phone-screen.js";
import { deviceWords } from "./devices-copy.js";
import { deviceStoppedLabel, deviceSwitchOn, isDeviceAsleep } from "./devices.js";

/**
 * The Computers page, as every client reads it.
 *
 * Three questions, always in this order: where this Opensteer runs, which
 * other computers its agents can use, and — for each — what it does for them.
 * The words are fixed here so a phone and a desktop can never describe the
 * same computer two ways.
 */

/** Where the Deployment runs: the top of the page, never a row. */
export interface ComputersHome {
  readonly kind: "mac";
  readonly machine: MachineSummary | null;
  readonly name: string;
}
export type ComputerGroupId = "others";

export interface ComputerGroup {
  readonly id: ComputerGroupId;
  readonly machines: readonly MachineSummary[];
  readonly title: string;
}

export interface ComputersOverview {
  /** The group a person's own new computer joins, which always shows. */
  readonly addTo: ComputerGroupId;
  readonly groups: readonly ComputerGroup[];
  readonly home: ComputersHome;
  /** The Deployment's own browser and messaging, drawn with the home. */
  readonly services: readonly MachineSummary[];
}

export function computersOverview(input: {
  readonly deploymentName: string;
  readonly hereId: string | null;
  readonly machines: readonly MachineSummary[];
  readonly publicOrigin: string | null;
}): ComputersOverview {
  const main = input.machines.find(hostsDeployment) ?? null;
  return {
    addTo: "others",
    home: { kind: "mac", machine: main, name: main?.name ?? input.deploymentName },
    services: input.machines.filter(isServiceMachine),
    groups: [
      {
        id: "others",
        title: "Other computers agents can use",
        machines: sortComputers(
          input.machines.filter((machine) => machine !== main && !isServiceMachine(machine)),
          input.hereId,
        ),
      },
    ],
  };
}

/**
 * Whether this row is one of the Deployment's own services rather than a
 * computer: a machine the Deployment owns that does one job — relay a
 * browser, deliver messages — and is never granted `agents`. Ownership
 * settles it, not the grant, because every computer a person adds carries
 * `messaging` too, for the conversations its own apps can carry.
 */
export function isServiceMachine(machine: MachineSummary): boolean {
  return (
    machine.capabilities === undefined &&
    machine.ownership === "deployment" &&
    !machine.allowedModules.includes("agents")
  );
}

/**
 * The Mac a Personal Deployment runs on. The Deployment owns it rather than a
 * person, and nothing else on a Personal Deployment is Deployment-owned but a
 * service.
 */
export function hostsDeployment(machine: MachineSummary): boolean {
  return machine.kind === "home";
}

/** The computer you are at, then the ones that are there, away, and expected. */
export function sortComputers(
  machines: readonly MachineSummary[],
  hereId: string | null,
): readonly MachineSummary[] {
  const rank = (machine: MachineSummary) => {
    if (hereId !== null && machine.id === hereId) return 0;
    if (machine.status === "online") return 1;
    return machine.status === "offline" ? 2 : 3;
  };
  return [...machines].sort((left, right) => rank(left) - rank(right));
}

/* ------------------------------------------------------------------------- *
 * A device, as what lives on it names it
 * ------------------------------------------------------------------------- */

/** The device a tab or a profile is on, when that is not the one you are at. */
export interface DeviceElsewhere {
  readonly glyph: ComputerGlyph;
  readonly id: string;
  readonly name: string;
  /** Its tabs and profiles wait while it is away. */
  readonly online: boolean;
}

function resolveMachine(
  machines: readonly MachineSummary[],
  id: string | null,
): MachineSummary | null {
  if (id === null) return null;
  return (
    machines.find((machine) => machine.id === id || machineSelfRunnerId(machine) === id) ?? null
  );
}

/**
 * The device to name beside something that lives on `deviceId`, or null when
 * that is where the reader is: what is here needs no label. A reader that
 * cannot say where it is, as a browser cannot, is at none of them.
 */
export function deviceElsewhere(
  machines: readonly MachineSummary[],
  deviceId: string | null,
  hereId: string | null,
): DeviceElsewhere | null {
  if (deviceId === null || deviceId === hereId) return null;
  const machine = resolveMachine(machines, deviceId);
  if (!machine) return null;
  const here = resolveMachine(machines, hereId);
  if (here && machine.id === here.id) return null;
  return {
    glyph: computerGlyph(machine),
    id: machine.id,
    name: machine.name,
    online: machine.status === "online",
  };
}

/**
 * The one order devices are listed in wherever tabs and profiles are sorted by
 * device: the one you are at, then the rest by name. Never by who is online or
 * busy, so a list does not move while agents work.
 */
export function orderDevices<Device extends { readonly id: string; readonly name: string }>(
  devices: readonly Device[],
  hereId: string | null,
): readonly Device[] {
  return [...devices].sort(
    (left, right) =>
      Number(right.id === hereId) - Number(left.id === hereId) ||
      left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
}

/**
 * What removing a device deletes: the browser profiles that live on it and
 * their sign-ins, or null when none do. A device that is away erases its files
 * only when it next learns it was removed, so that is all it is promised.
 */
export function deviceRemovalProfiles(
  machine: Pick<MachineSummary, "id" | "name" | "status" | "selfRunnerId" | "capabilities">,
  profiles: readonly { readonly homeRunnerId: string | null; readonly name: string }[],
): string | null {
  const runnerId = machineSelfRunnerId(machine);
  if (!runnerId) return null;
  const held = profiles.filter(({ homeRunnerId }) => homeRunnerId === runnerId);
  if (held.length === 0) return null;
  const deleted =
    held.length === 1
      ? `Its browser profile ${held[0]!.name} and its sign-ins are deleted.`
      : `Its ${held.length} browser profiles and their sign-ins are deleted.`;
  return machine.status === "online"
    ? deleted
    : `${deleted} ${machine.name} erases ${held.length === 1 ? "it" : "them"} the next time it connects.`;
}

/** The managed computer can keep running after its device connection is removed. */
export function deviceRemovalImpact(
  machine: Parameters<typeof deviceRemovalProfiles>[0],
  profiles: Parameters<typeof deviceRemovalProfiles>[1],
  environments: readonly Pick<
    EnvironmentSummary,
    "kind" | "runnerId" | "managedWorkspace" | "connected" | "can"
  >[] = [],
): string {
  const profileLoss = deviceRemovalProfiles(machine, profiles);
  const runnerId = machineSelfRunnerId(machine);
  // Use only the current Home's proof. A name, platform or another computer's
  // wake permission is never enough to identify this device.
  const managed =
    runnerId &&
    environments.some(
      (env) =>
        env.kind === "local" &&
        env.runnerId === runnerId &&
        (env.managedWorkspace || (!env.connected && env.can.wakeWorkspace)),
    );
  if (!managed) return profileLoss ?? "Browser profiles kept on it are deleted.";
  const warning =
    "Removing this device doesn’t stop Linux. It can keep running and incur charges. " +
    "To stop Linux, go to Settings → Account → Opensteer Cloud Computer.";
  return profileLoss ? `${profileLoss} ${warning}` : warning;
}

export const deviceConnectedNoticeLifetimeMs = 7 * 24 * 60 * 60 * 1_000;

/**
 * Connected-device notices visible on this device: excludes the newly connected
 * device itself and notices older than 7 days.
 */
export function visibleDeviceConnectedNotices(
  notices: readonly DeviceConnectedNotice[] | undefined,
  hereId: string | null,
  now = new Date(),
): readonly DeviceConnectedNotice[] {
  if (!notices?.length) return [];
  const cutoff = now.getTime() - deviceConnectedNoticeLifetimeMs;
  return notices.filter(
    (notice) =>
      (hereId === null || notice.deviceId !== hereId) && Date.parse(notice.connectedAt) > cutoff,
  );
}

/** The question asked before a device is removed, the same for every device. */
export function deviceRemovalConfirmation(
  machine: Pick<MachineSummary, "id" | "name" | "status" | "selfRunnerId" | "capabilities">,
  profiles: Parameters<typeof deviceRemovalProfiles>[1],
): { readonly confirm: string; readonly message: string; readonly title: string } {
  return {
    confirm: "Remove device",
    message: [deviceRemovalProfiles(machine, profiles), "Agents lose access to this device."]
      .filter((part): part is string => part !== null)
      .join(" "),
    title: `Remove ${machine.name}?`,
  };
}

/* ------------------------------------------------------------------------- *
 * One computer
 * ------------------------------------------------------------------------- */

/** The picture a computer is drawn with: its own shape, or a plain computer. */
export type ComputerGlyph = "laptop" | "desktop" | "compact" | "server" | "phone" | "computer";

export function computerGlyph(machine: MachineSummary): ComputerGlyph {
  return machine.device?.form ?? "computer";
}

/**
 * What a phone is called where its name is not enough. The platform decides
 * only the word: an iPhone is Apple's own, any other phone a phone.
 */
export function phoneNoun(platform: RunnerDevicePlatform | null): "iPhone" | "phone" {
  return platform === "ios" ? "iPhone" : "phone";
}

/** Whether a device lends its apps, as the Host last heard it advertise them. */
export function deviceLendsApps(
  machine: Pick<MachineSummary, "modules" | "capabilities">,
): boolean {
  return machine.capabilities
    ? machine.capabilities.some((entry) => entry.id === "apps")
    : machine.modules.integrations !== undefined;
}

/**
 * A device's browser, as its page lists it: the profiles that live there, why
 * it is not working while the device is there, or that the device has never
 * offered one although it may. Null where it may not hold browsers at all.
 */
export type DeviceBrowser =
  | { readonly kind: "lent"; readonly profiles: number }
  | { readonly kind: "unavailable"; readonly detail: string }
  | { readonly kind: "not-offered" };

export function deviceBrowser(
  machine: Pick<
    MachineSummary,
    "allowedModules" | "id" | "modules" | "status" | "capabilities" | "selfRunnerId"
  >,
  profiles: readonly { readonly homeRunnerId: string | null }[],
): DeviceBrowser | null {
  if (
    !(machine.capabilities
      ? machine.capabilities.some((entry) => entry.id === "browser")
      : machine.allowedModules.includes("browser"))
  )
    return null;
  const module = machine.modules.browser;
  if (module === undefined) return { kind: "not-offered" };
  // An away device says nothing fresh about its browser; its profiles still live there.
  if (machine.status === "online" && module.readiness === "unavailable" && module.detail !== null)
    return { detail: module.detail, kind: "unavailable" };
  return {
    kind: "lent",
    profiles: profiles.filter(
      ({ homeRunnerId }) => homeRunnerId !== null && homeRunnerId === machineSelfRunnerId(machine),
    ).length,
  };
}

/** The browser row's value: how many profiles live there, or why there are none to use. */
export function deviceBrowserDetail(browser: DeviceBrowser): string {
  switch (browser.kind) {
    case "lent":
      return browser.profiles === 0
        ? "No profiles"
        : browser.profiles === 1
          ? "1 profile"
          : `${browser.profiles} profiles`;
    case "unavailable":
      return browser.detail;
    case "not-offered":
      return "Not available";
  }
}

export type ServiceGlyph = "browser" | "messaging";

export function serviceGlyph(machine: MachineSummary): ServiceGlyph {
  return machine.allowedModules.includes("browser") ? "browser" : "messaging";
}

/** What a service does, in the words it is listed by. */
export function serviceLabel(machine: MachineSummary): string {
  return serviceGlyph(machine) === "browser" ? "Web browser" : "Messaging";
}

/**
 * One thing agents can use on a computer, as its row and its page draw it.
 * `screen` is a phone's whole screen.
 */
export type ComputerUse =
  | { readonly definitionId: string; readonly kind: "app"; readonly name: string }
  | { readonly kind: "screen-app"; readonly name: string }
  | { readonly kind: "screen" }
  | { readonly count: number; readonly kind: "folders" }
  | { readonly kind: "commands" };

/** The apps a person connected on a computer, which only its owner is told. */
export interface ComputerAppsData {
  readonly connections: readonly import("../host/device-projection.js").ClientComputerConnection[];
  readonly definitions: readonly IntegrationDefinitionSummaryView[];
}

/**
 * Everything agents working elsewhere can use on this computer: its apps, the
 * apps they may see and operate, a phone's screen, its folders and its
 * commands. `apps` is null while the owner's app list is still loading.
 */
export function computerUses(
  machine: MachineSummary,
  apps: ComputerAppsData | null,
): readonly ComputerUse[] {
  const uses: ComputerUse[] = [];
  if (apps && deviceSwitchOn(machine, "apps") !== false) {
    for (const row of computerAppRows({ ...apps, machine })) {
      if (row.access === null) continue;
      uses.push({ definitionId: row.definition.id, kind: "app", name: row.definition.name });
    }
    const screen = computerUseView({ ...apps, hostConnected: true, machine });
    for (const app of screen?.apps ?? []) {
      if (!app.blocked) uses.push({ kind: "screen-app", name: app.identity.displayName });
    }
    const phone = phoneUseView({ ...apps, hostConnected: true, machine });
    if (phone?.access) uses.push({ kind: "screen" });
  }
  const policy = machine.access?.policy;
  if (policy && deviceSwitchOn(machine, "files") === true) {
    const folders = policy.shares.filter((share) => share.path.trim() !== "").length;
    if (folders > 0) uses.push({ count: folders, kind: "folders" });
    if (policy.commands) uses.push({ kind: "commands" });
  }
  return uses;
}

/** `Messages`, `Messages and Notes`, `Messages, Notes and 2 folders`, `its screen`. */
export function computerUsesPhrase(uses: readonly ComputerUse[]): string {
  const words = uses.map((use) => {
    switch (use.kind) {
      case "app":
      case "screen-app":
        return use.name;
      case "screen":
        return "its screen";
      case "folders":
        return use.count === 1 ? "1 folder" : `${use.count} folders`;
      case "commands":
        return "commands";
    }
  });
  if (words.length <= 1) return words[0] ?? "";
  if (words.length <= 3) return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
  return `${words.slice(0, 2).join(", ")} and ${words.length - 2} more`;
}

/**
 * What a computer does for this Deployment, in the words its row says.
 *
 * Null when there is nothing honest to say: another person's computer whose
 * sharing is theirs, or one whose apps are still loading.
 */
export type ComputerRole = "works" | "uses" | "idle" | "waiting";

export const computerRoleLabel: Readonly<Record<ComputerRole, string>> = {
  idle: "Nothing shared yet",
  uses: "Agents can use it",
  waiting: "Waiting to connect",
  works: "Agents work here",
};

export function computerRole(
  machine: MachineSummary,
  uses: readonly ComputerUse[],
  appsLoaded: boolean,
): ComputerRole | null {
  if (machine.status === "pending") return "waiting";
  if (machine.selfRunnerId && machine.modules.agents) return "works";
  // A device that lends its browser has shared something even with no app on.
  if (uses.length > 0 || deviceSwitchOn(machine, "browser") === true) return "uses";
  if (!appsLoaded) return null;
  return "idle";
}

export type ComputerStatusTone = "online" | "offline" | "waiting";

export interface ComputerStatus {
  readonly label: string;
  readonly tone: ComputerStatusTone;
}

/**
 * How a computer is, in the one set of words every app shows for it — Devices, the footer,
 * Change…, the chooser and the menu bar: a person's own computer is Awake, or Asleep with when it
 * was last seen; a Cloud Computer or a server never sleeps, so it is On or Not responding. A phone
 * keeps its own words.
 */
export function computerPresence(input: {
  readonly awake: boolean;
  /** A Cloud Computer or a server, which is never asleep. */
  readonly alwaysOn?: boolean | undefined;
  /** When it was last heard from, if known. */
  readonly seenAt?: string | null | undefined;
  readonly now?: Date | undefined;
}): string {
  if (input.alwaysOn)
    return deviceWords(input.awake ? "devices.status.on" : "devices.status.notResponding");
  if (input.awake) return deviceWords("devices.status.awake");
  return input.seenAt
    ? deviceWords("devices.status.asleep", {
        time: formatRelativeTime(input.seenAt, input.now ?? new Date()),
      })
    : deviceWords("devices.status.asleepNow");
}

/** A computer or a server, which `computerPresence` describes, rather than a phone. */
export function isComputerMachine(machine: Pick<MachineSummary, "kind" | "phoneDisplay">): boolean {
  return (
    (machine.kind === "computer" || machine.kind === "home" || machine.kind === "server") &&
    !machine.phoneDisplay
  );
}

/**
 * `alwaysOn`: the machine is a Cloud Computer or a server, which is never asleep. A machine listed
 * as a server always is.
 */
export function computerStatus(
  machine: MachineSummary,
  now = new Date(),
  options: { readonly alwaysOn?: boolean } = {},
): ComputerStatus {
  // A phone of only its screen is as its screen is; one with the app is as the phone is.
  if (machine.phoneDisplay && !phoneHasApp(machine)) {
    const availability = machine.phoneDisplay.control;
    if (availability.reason?.kind === "driver-update-required" && machine.detail)
      return { label: machine.detail, tone: "waiting" };
    // An Android phone's screen control is on the phone itself, never on a Mac.
    const android = hasAndroidScreen(machine) ? phoneScreenStatus(machine) : null;
    if (android) return { label: android.label, tone: android.tone };
    return {
      label:
        availability.state === "ready"
          ? "Ready"
          : availability.reason
            ? deviceReasonLabel(availability.reason)
            : "Unavailable",
      tone:
        availability.state === "ready"
          ? "online"
          : availability.reason?.kind === "not-connected" ||
              availability.reason?.kind === "driver-offline"
            ? "offline"
            : "waiting",
    };
  }
  if (
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending"
  )
    return {
      label: machine.detail ?? `Update Opensteer on ${machine.name}.`,
      tone: "waiting",
    };
  // The person's Stop on the computer itself says more than online or offline.
  const stopped = deviceStoppedLabel(machine, now);
  if (stopped) return { label: stopped, tone: "waiting" };
  const computer = isComputerMachine(machine);
  const alwaysOn = options.alwaysOn === true || machine.kind === "server";
  if (machine.status === "online")
    return {
      label: computer
        ? computerPresence({ awake: true, alwaysOn })
        : deviceWords("devices.status.online"),
      tone: "online",
    };
  if (machine.status === "pending") {
    const minutes = machine.expiresAt
      ? Math.max(0, Math.ceil((new Date(machine.expiresAt).getTime() - now.getTime()) / 60_000))
      : 0;
    return {
      label: minutes > 0 ? `Code expires in ${minutes} min` : "Code expired",
      tone: "waiting",
    };
  }
  // An iPhone is away whenever Opensteer is closed on it, which is not news.
  if (isDataPhone(machine)) {
    return {
      label: `Offline · Available while Opensteer is open on ${machine.name}`,
      tone: "offline",
    };
  }
  // A computer that doesn't answer is asleep, as the screen that says so calls it; only how
  // recently it was seen tells the two dots apart.
  if (computer || isDeviceAsleep(machine)) {
    return {
      label: computerPresence({
        awake: false,
        alwaysOn,
        seenAt: machine.lastSeenAt ?? machine.asleepSince,
        now,
      }),
      tone: isDeviceAsleep(machine) ? "waiting" : "offline",
    };
  }
  return {
    label: machine.lastSeenAt
      ? deviceWords("devices.status.offline", {
          time: formatRelativeTime(machine.lastSeenAt, now),
        })
      : deviceWords("devices.status.offlineNow"),
    tone: "offline",
  };
}

/**
 * Where a phone reader chooses what agents can use on a computer it cannot
 * manage from here: a computer's own Opensteer, or the iPhone itself.
 */
export function computerUsesChosenElsewhere(machine: MachineSummary): string {
  return isDataPhone(machine)
    ? `Choose which apps agents can use on ${machine.name} in Opensteer on that iPhone.`
    : `Choose which apps, folders and commands agents can use on ${machine.name} in Opensteer on a computer.`;
}

function isDataPhone(machine: MachineSummary): boolean {
  const projected = machine;
  return projected.kind === "phone" && !projected.phoneDisplay;
}
