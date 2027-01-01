import { personalNoticeLifetimeMs } from "@opensteer/core";
import type { EnvironmentSummary, HostSnapshot } from "../host/client.js";
import { machineSelfRunnerId, deviceReasonLabel } from "../host/device-projection.js";
import {
  deviceKind,
  type DeviceConnectedNotice,
  type MachineSummary,
  type RunnerDevicePlatform,
} from "@opensteer/protocol";
import { formatRelativeTime } from "../host/thread-list-model.js";
import {
  hasAndroidScreen,
  phoneHasApp,
  phonePlatform,
  phoneRemovalCopy,
  phoneScreenStatus,
  screenControlAttached,
} from "../integrations/phone-screen.js";
import { deviceWords } from "./devices-copy.js";
import { deviceStoppedLabel, isDeviceAsleep } from "./devices.js";

/**
 * One computer or phone, as every client reads it. The words are fixed here so a phone and a
 * desktop can never describe the same computer two ways.
 */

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

/**
 * Null until the Home answers. Older Homes without a homeKind keep their offers.
 * A Cloud Computer needs a registered Mac, even if it is asleep or offline.
 */
export function shouldOfferDeviceApps(
  snapshot: Pick<HostSnapshot, "identityConfig" | "loadedResources" | "machines">,
): boolean | null {
  // Reading these fields subscribes to them, including while their first read is pending.
  const { identityConfig, machines, loadedResources } = snapshot;
  if (!identityConfig || !loadedResources.includes("identity")) return null;
  if (identityConfig.homeKind !== "cloud-computer") return true;
  if (!loadedResources.includes("machine")) return null;
  return machines.some(
    (machine) =>
      machine.ownership === "mine" &&
      machine.status !== "pending" &&
      machine.device?.platform === "macos" &&
      !machine.phoneDisplay &&
      // Older lists carry the app's signed device facts without a kind.
      (machine.kind ?? deviceKind({ ...machine, main: false })) === "computer",
  );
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

/** The Home removes a profile even when it cannot confirm deletion on the device. */
export function deviceRemovalProfiles(
  machine: Pick<MachineSummary, "id" | "name" | "status" | "selfRunnerId" | "capabilities">,
  profiles: readonly { readonly homeRunnerId: string | null; readonly name: string }[],
  here = false,
): string | null {
  const runnerId = machineSelfRunnerId(machine);
  if (!runnerId) return null;
  const held = profiles.filter(({ homeRunnerId }) => homeRunnerId === runnerId);
  if (held.length === 0) return null;
  const one = held.length === 1;
  const subject = one ? `the browser profile ${held[0]!.name}` : `${held.length} browser profiles`;
  return here
    ? `Opensteer deletes ${subject} and the sign-ins saved in ${one ? "it" : "them"}.`
    : `Opensteer removes ${subject}.`;
}

const unnamedProfiles = "Opensteer removes any browser profiles kept on it.";
const localCopies = "Local copies and saved sign-ins may remain";
export const desktopProfileRemoval = "Local copies may remain until Opensteer restarts.";
export const phoneProfileRemoval = "You may need to restart the app to finish deleting them.";
export { phoneProfileRemoval as androidProfileRemoval };

/** One vault per Mac user, shared by all Homes. A vault the Mac cannot identify stays. */
export const macRemovalErases =
  "Phone screen control through this Mac stops. Opensteer tries to erase all its saved passwords, cards and iPhone passcodes on the Mac, even for other Opensteers.";

/** A local sign-out can finish before the Home receives the removal request. */
export function computerRemovalWorkIn(names?: string): string {
  const from = names ? ` from ${names}` : "";
  return (
    `Once this computer is removed${from}, agents lose access and linked Opensteer sign-ins end. ` +
    "Its waiting and running tasks fail and its automations pause. " +
    "Even idle tasks may never run again. Adding the computer back won’t restore them."
  );
}

export const computerRemovalWork = computerRemovalWorkIn();

/** The managed computer can keep running after its device connection is removed. */
export function deviceRemovalImpact(
  machine: Parameters<typeof deviceRemovalProfiles>[0] & Pick<MachineSummary, "device">,
  profiles: Parameters<typeof deviceRemovalProfiles>[1],
  environments: readonly Pick<EnvironmentSummary, "kind" | "runnerId" | "managedWorkspace">[] = [],
): string {
  const runnerId = machineSelfRunnerId(machine);
  // Only the Home says which computer is the managed one, never a name or platform.
  const managed =
    runnerId &&
    environments.some(
      (env) => env.kind === "local" && env.runnerId === runnerId && env.managedWorkspace,
    );
  const loss = deviceRemovalProfiles(machine, profiles) ?? (managed ? null : unnamedProfiles);
  const mac = machine.device?.platform === "macos";
  const warning = managed
    ? "Removing this device doesn’t stop Linux. It can keep running and cost money. " +
      "To stop Linux, go to Settings → Account → Opensteer Cloud Computer."
    : mac
      ? macRemovalErases
      : null;
  return [
    loss ? `${loss} ${localCopies}.` : null,
    mac && machine.status !== "online" ? "Erasure must wait until the Mac reconnects." : null,
    warning,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A computer leaves one Home, either here or from another device. */
export function computerRemovalCopy(input: {
  readonly machine: Parameters<typeof deviceRemovalImpact>[0];
  readonly thisDevice: boolean;
  readonly profiles: Parameters<typeof deviceRemovalImpact>[1];
  readonly environments?: Parameters<typeof deviceRemovalImpact>[2];
}) {
  const { machine, thisDevice, profiles, environments } = input;
  const impact = thisDevice
    ? [
        deviceRemovalProfiles(machine, profiles, true) ??
          "Opensteer’s browser profiles here are deleted.",
        desktopProfileRemoval,
        machine.device?.platform === "macos" ? macRemovalErases : null,
        "Your files stay.",
      ]
        .filter(Boolean)
        .join(" ")
    : deviceRemovalImpact(machine, profiles, environments);
  return {
    label: thisDevice ? "Sign out and remove this computer" : "Remove",
    title: thisDevice ? "Sign out and remove this computer?" : `Remove ${machine.name}?`,
    body: `${computerRemovalWork} ${impact}`,
    confirm: thisDevice ? "Sign out and remove" : "Remove",
  };
}

/** Only the phone's own app holds profiles. A screen driver may be a different computer. */
export function phoneRemovalWithProfiles(
  machine: Parameters<typeof deviceRemovalImpact>[0] &
    Pick<MachineSummary, "kind" | "drivers" | "phoneDisplay">,
  profiles: Parameters<typeof deviceRemovalProfiles>[1],
  deploymentName: string,
) {
  const app = phoneHasApp(machine) || !machine.phoneDisplay;
  const copy = phoneRemovalCopy({
    name: machine.name,
    deploymentName,
    app,
    screen: screenControlAttached(machine),
    ios: phonePlatform(machine) === "ios",
    previouslyPaired: machine.phoneDisplay?.setup.location === "driver-mac",
  });
  if (!app) return copy;
  // The screen alone can put a phone online. Only its app can erase local profiles.
  return {
    ...copy,
    body: [
      copy.body,
      deviceRemovalProfiles(machine, profiles) ?? unnamedProfiles,
      `${localCopies} until the app reconnects.`,
      phoneProfileRemoval,
    ].join(" "),
  };
}

export const deviceConnectedNoticeLifetimeMs = personalNoticeLifetimeMs;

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

export type ComputerStatusTone = "online" | "offline" | "waiting";

export interface ComputerStatus {
  readonly label: string;
  readonly tone: ComputerStatusTone;
}

/**
 * How a device is, in the one set of words every app shows for it — Devices, the footer,
 * the chooser and the menu bar: a person's own computer or phone is Awake, or Asleep with
 * when it was last seen; a Cloud Computer or a server never sleeps, so it is On or Not responding.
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

/** A server, which is never asleep. */
export function isServerMachine(machine: Pick<MachineSummary, "kind">): boolean {
  return machine.kind === "server";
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
          ? computerPresence({ awake: true })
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
  if (machine.unconfirmed)
    return { label: deviceWords("devices.status.connecting"), tone: "waiting" };
  const alwaysOn = options.alwaysOn === true || isServerMachine(machine);
  if (machine.status === "online")
    return { label: computerPresence({ awake: true, alwaysOn }), tone: "online" };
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
      label: `${computerPresence({ awake: false })} · Available while Opensteer is open on ${machine.name}`,
      tone: "offline",
    };
  }
  // A device that doesn't answer is asleep, as the screen that says so calls it; only how
  // recently it was seen tells the two dots apart.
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

function isDataPhone(machine: MachineSummary): boolean {
  const projected = machine;
  return projected.kind === "phone" && !projected.phoneDisplay;
}
