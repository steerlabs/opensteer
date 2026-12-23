import { deviceWords } from "./devices-copy.js";
import { computerStatus, isServiceMachine } from "./computers.js";
import type { AuthSessionSummary } from "@opensteer/core";
import {
  deviceAccess,
  deviceAllowed,
  isDevicePolicyCapability,
  type DeviceCapability as DeviceCapabilityEntry,
  type DevicePolicyCapability,
  type DesktopDeviceMembership,
  type MachineSummary,
  type OtherDevice,
} from "@opensteer/protocol";
import { hostsDeployment } from "./computers.js";

export type DeviceMembership =
  | {
      readonly state:
        | "hosting"
        | "needs-setup"
        | "setting-up"
        | "ready"
        | "removed"
        | "sign-in-again"
        | "not-applicable";
    }
  | { readonly state: "finish-setup"; readonly reason: string };

export interface DeviceMembershipInput {
  readonly applicable: boolean;
  readonly hosting: boolean;
  readonly authenticated: boolean;
  readonly membership: DesktopDeviceMembership | null;
  readonly settingUp?: boolean;
  readonly finishSetupReason?: string | null;
}

export function deviceMembership(input: DeviceMembershipInput): DeviceMembership {
  if (!input.applicable) return { state: "not-applicable" };
  if (input.hosting) return { state: "hosting" };
  if (input.membership?.state === "removed" || input.membership?.state === "leaving")
    return { state: "removed" };
  if (!input.authenticated) return { state: "sign-in-again" };
  if (input.settingUp) return { state: "setting-up" };
  if (input.membership?.state === "active" && input.membership.enrolled === false)
    return input.membership.runnerId
      ? {
          state: "finish-setup",
          reason: input.finishSetupReason ?? "This device didn’t finish joining",
        }
      : { state: "needs-setup" };
  if (input.finishSetupReason) return { state: "finish-setup", reason: input.finishSetupReason };
  if (input.membership?.state === "waiting")
    return { state: "finish-setup", reason: "Waiting for this Opensteer" };
  return { state: input.membership?.state === "active" ? "ready" : "needs-setup" };
}

/** Designer copy for a sleeping Device on its detail page. */
export const deviceAsleepExplanation = deviceWords("devices.asleep.explain");

/**
 * Whether the Home currently reports this Device as asleep (disconnected after
 * its Runner reported going to sleep, within the Home's sleep window).
 */
export function isDeviceAsleep(machine: Pick<MachineSummary, "status" | "asleepSince">): boolean {
  return (
    machine.status === "offline" &&
    typeof machine.asleepSince === "string" &&
    machine.asleepSince.length > 0
  );
}

/**
 * Whether the person stopped agents on this Device from the Device itself
 * ("Stop everything on this Mac"), as its Runner told the Home.
 */
export function isDeviceStopped(machine: Pick<MachineSummary, "agentsStoppedSince">): boolean {
  return typeof machine.agentsStoppedSince === "string" && machine.agentsStoppedSince.length > 0;
}

/** "Stopped on Studio Mac · since 10:42 AM", or null when agents are not stopped there. */
export function deviceStoppedLabel(
  machine: Pick<MachineSummary, "agentsStoppedSince" | "name">,
  now = new Date(),
  locale?: string,
): string | null {
  if (!isDeviceStopped(machine)) return null;
  const at = new Date(machine.agentsStoppedSince!);
  const when =
    at.toDateString() === now.toDateString()
      ? at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
      : at.toLocaleDateString(locale, { month: "short", day: "numeric" });
  return `Stopped on ${machine.name} · since ${when}`;
}

/** Calm explanation shown on a sleeping Device's page, or null when not asleep. */
export function deviceAsleepDetail(
  machine: Pick<MachineSummary, "status" | "asleepSince" | "device">,
): string | null {
  if (!isDeviceAsleep(machine)) return null;
  // Of the computers that say they sleep, only a Cloud Computer runs Linux, and its Home wakes it.
  return machine.device?.platform === "linux"
    ? deviceWords("devices.asleep.wakes")
    : deviceAsleepExplanation;
}

/** Whether the Home removes this computer once its Runner has been disconnected for 10 minutes. */
export function isTemporaryComputer(machine: Pick<MachineSummary, "lifecycle">): boolean {
  return machine.lifecycle === "temporary";
}

/** One-sentence explanation shown on a temporary computer's page, or null otherwise. */
export function deviceTemporaryDetail(machine: Pick<MachineSummary, "lifecycle">): string | null {
  return isTemporaryComputer(machine) ? deviceWords("devices.temporary.explain") : null;
}

export interface DeviceRow {
  readonly machine: MachineSummary;
  readonly sessions: readonly AuthSessionSummary[];
  readonly label: string;
  readonly status: string;
  readonly asleep: boolean;
  readonly asleepDetail: string | null;
  readonly temporary: boolean;
  readonly temporaryDetail: string | null;
  readonly capabilitySummary: string | null;
  readonly thisDevice: boolean;
}
export interface SignedInDeviceRow {
  readonly session: AuthSessionSummary;
  readonly label: string;
  readonly status: string;
}
export interface DevicesView {
  readonly devices: readonly DeviceRow[];
  readonly alsoSignedIn: readonly SignedInDeviceRow[];
  readonly alsoSignedInCaption: string;
  readonly otherDevices: readonly OtherDevice[];
}
export function devicesView(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly AuthSessionSummary[];
  readonly hereId: string | null;
  readonly otherDevices?: readonly OtherDevice[];
}): DevicesView {
  const machines = input.machines.filter((machine) => !isServiceMachine(machine));
  const ids = new Set(machines.map((machine) => machine.id));
  const rank = (machine: MachineSummary) =>
    machine.id === input.hereId ? 0 : isHomeDevice(machine) ? 1 : 2;
  return {
    devices: [...machines]
      .sort((a, b) => rank(a) - rank(b))
      .map((machine) => ({
        machine,
        sessions: input.sessions.filter((session) => session.deviceId === machine.id),
        label: machine.name,
        asleep: isDeviceAsleep(machine),
        asleepDetail: deviceAsleepDetail(machine),
        temporary: isTemporaryComputer(machine),
        temporaryDetail: deviceTemporaryDetail(machine),
        capabilitySummary: machine.capabilities
          ? deviceCapabilitiesView(machine).summary
          : machine.phoneDisplay
            ? "Screen control"
            : null,
        status:
          deviceStoppedLabel(machine) ??
          (isHomeDevice(machine) ? deviceWords("devices.tag.main") : computerStatus(machine).label),
        thisDevice: machine.id === input.hereId,
      })),
    alsoSignedIn: input.sessions
      .filter((session) => !session.deviceId || !ids.has(session.deviceId))
      .map((session) => ({
        session,
        label: session.deviceLabel,
        status: session.current
          ? "This window"
          : /Opensteer/i.test(session.deviceLabel)
            ? "Update to finish setup"
            : "Signed in",
      })),
    alsoSignedInCaption: deviceWords("devices.alsoSignedIn.caption"),
    otherDevices: input.otherDevices ?? [],
  };
}

export function isHomeDevice(machine: MachineSummary): boolean {
  return hostsDeployment(machine);
}

/** A capability a device reports and its stored policy backs. */
export type DeviceCapability = DevicePolicyCapability;

/** The switch words for each capability a device's policy holds. */
export const deviceCapabilityLabels: Readonly<Record<DevicePolicyCapability, string>> = {
  browser: deviceWords("devices.switch.browser"),
  apps: deviceWords("devices.switch.apps"),
  files: deviceWords("devices.switch.files"),
  commands: deviceWords("devices.switch.commands"),
  agents: deviceWords("devices.switch.agents"),
};

/**
 * A capability's name, for any id a device reports: the name its own list gives it, else the
 * switch's words, else the id itself.
 */
export function deviceCapabilityName(
  id: string,
  machine?: Pick<MachineSummary, "capabilities"> | null,
): string {
  const listed = machine?.capabilities?.find((entry) => entry.id === id)?.name;
  if (listed) return listed;
  return isDevicePolicyCapability(id) ? deviceCapabilityLabels[id] : id;
}

/** The entry a device reports for a capability, or undefined when it reports none. */
export function deviceCapability(
  machine: Pick<MachineSummary, "capabilities">,
  id: string,
): DeviceCapabilityEntry | undefined {
  return machine.capabilities?.find((entry) => entry.id === id);
}

/** Whether a reported policy capability is usable in the latest policy this viewer holds. */
export function deviceSwitchOn(
  machine: MachineSummary,
  capability: DeviceCapability,
): boolean | null {
  if (machine.capabilities && !deviceCapability(machine, capability)) return false;
  return machine.access ? deviceAccess(machine.access.policy)[capability] : null;
}

/** "Mac", "iPhone", "phone" or "computer": what the person calls this device. */
export function deviceNoun(machine: Pick<MachineSummary, "device" | "kind">): string {
  if (
    machine.device?.form === "phone" ||
    machine.kind === "phone" ||
    machine.kind === "agent-phone"
  )
    return machine.device?.platform === "ios" ? "iPhone" : "phone";
  return machine.device?.platform === "macos" ? "Mac" : "computer";
}

/** A phone's Screen entry: the screen it lends, or the iPhone screen still to set up. */
function isPhoneScreenEntry(
  machine: Pick<MachineSummary, "phoneDisplay">,
  entry: DeviceCapabilityEntry,
): boolean {
  return entry.id === "iphone-screen" || (entry.id === "apps" && Boolean(machine.phoneDisplay));
}

/** How a Revoke takes an allowed capability away: its policy switch, or its app's approval. */
export type DeviceRevoke =
  | { readonly kind: "policy"; readonly capability: DeviceCapability }
  | { readonly kind: "approval"; readonly approvalId: string };

export interface DeviceAllowedRow {
  readonly id: string;
  readonly name: string;
  /** Quiet words under the name: its level and what the device says, such as "Write-only". */
  readonly detail: string | null;
  /** Null where it cannot be taken away here (fixed on the main computer). */
  readonly revoke: DeviceRevoke | null;
  readonly protected: boolean;
}

export interface DeviceCapabilitiesView {
  /**
   * "Let agents use this Mac": null on the main computer, which is always in use and has no
   * switch, and while this viewer holds no policy for the device.
   */
  readonly use: { readonly label: string; readonly on: boolean } | null;
  readonly allowed: readonly DeviceAllowedRow[];
  /** "Not yet: Calendar, Photos (agents ask first)", or null when nothing is left to ask for. */
  readonly notYet: string | null;
  /** What the person still sets up on the device itself, and how. A phone's screen is not here. */
  readonly setUp: readonly {
    readonly id: string;
    readonly name: string;
    readonly detail: string;
  }[];
  /** The main computer's one line about Files and Run commands, or null elsewhere. */
  readonly protectedLine: string | null;
  /** The Devices list's line under the device. */
  readonly summary: string;
}

const levelWords = { read: "Read only", "read-write": "Read and write" } as const;

/**
 * A device's page, from the list of what it reports: the one switch, what the person allowed, and
 * what agents still have to ask for. Nothing here is a fixed list of capabilities; a capability the
 * client has never heard of shows by the name the Home gave it.
 */
export function deviceCapabilitiesView(machine: MachineSummary): DeviceCapabilitiesView {
  // Browser exit is a machine service with separate local consent.
  const entries = machine.capabilities?.filter((c) => c.id !== "browser-exit") ?? [];
  const home = isHomeDevice(machine);
  const noun = deviceNoun(machine);
  const useOn = home || !machine.access ? true : deviceAccess(machine.access.policy).use;
  // A saved change reaches this viewer's policy before the Home lists the device again: a switch
  // the policy holds reads from it, so Revoke and an answered ask show at once.
  const stored = machine.access && !home ? deviceAllowed(machine.access.policy) : null;
  const current = entries.map((entry) =>
    stored && isDevicePolicyCapability(entry.id)
      ? { ...entry, allowed: stored[entry.id], revocable: stored[entry.id] }
      : entry,
  );
  // A phone's screen has its own Screen control section, so its lists leave it out.
  const listed =
    noun === "phone" || noun === "iPhone"
      ? current.filter((entry) => !isPhoneScreenEntry(machine, entry))
      : current;
  const allowed = listed
    .filter((entry) => entry.allowed)
    .map((entry): DeviceAllowedRow => ({
      id: entry.id,
      name: entry.name,
      detail:
        [entry.level ? levelWords[entry.level] : null, entry.detail ?? null]
          .filter((part): part is string => part !== null)
          .join(" · ") || null,
      revoke: !entry.revocable
        ? null
        : entry.approvalId
          ? { kind: "approval", approvalId: entry.approvalId }
          : isDevicePolicyCapability(entry.id)
            ? { kind: "policy", capability: entry.id }
            : null,
      protected: entry.protected === true,
    }));
  const needsSetUp = (entry: (typeof current)[number]) =>
    !entry.allowed && entry.reason?.kind === "setup-required";
  const setUp = listed
    .filter(needsSetUp)
    .map((entry) => ({ id: entry.id, name: entry.name, detail: entry.detail ?? "Not set up yet" }));
  const notYet = listed
    .filter((entry) => !entry.allowed && !needsSetUp(entry))
    .map((entry) => entry.name);
  // A phone's screen is usable only while agents are approved on it (screen control turned off,
  // or set up but not yet on, has none).
  const usable = useOn
    ? current
        .filter(
          (entry) =>
            entry.allowed && (!isPhoneScreenEntry(machine, entry) || entry.level !== undefined),
        )
        .map((entry) => entry.name)
    : [];
  return {
    use: home || !machine.access ? null : { label: `Let agents use this ${noun}`, on: useOn },
    allowed,
    setUp,
    notYet: notYet.length > 0 ? `Not yet: ${notYet.join(", ")} (agents ask first)` : null,
    protectedLine: entries.some((entry) => entry.protected)
      ? `Files and Run commands on the computer your agents run on are only for agents with full access.`
      : null,
    summary: !useOn
      ? `Agents can't use this ${noun}`
      : usable.length > 0
        ? `Agents can use ${usable.join(", ")}`
        : "Agents ask first",
  };
}

export function assertDeviceSessionAllowed(
  membership: DesktopDeviceMembership | null | undefined,
): void {
  if (membership?.state === "removed" || membership?.state === "leaving")
    throw new Error("This Mac was removed. Add it again to use it with this Opensteer.");
  if (membership?.sessionState === "confirming")
    throw new Error("Waiting for this Mac to confirm it’s still a device.");
  if (membership?.sessionState === "sign-in-again")
    throw new Error("Sign in again to this Opensteer.");
}
