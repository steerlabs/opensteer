import { deviceWords } from "./devices-copy.js";
import { computerStatus, isServiceMachine } from "./computers.js";
import type { AuthSessionSummary } from "@opensteer/core";
import {
  deviceAccess,
  type DesktopDeviceMembership,
  type DeviceChoice,
  type MachineSummary,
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
export function isDeviceAsleep(
  machine: Pick<MachineSummary, "status" | "asleepSince" | "unconfirmed">,
): boolean {
  return (
    machine.status === "offline" &&
    !machine.unconfirmed &&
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
}
/** A device's logins go with its removal, even while the device list is loading. */
export function isSeparateSignIn(session: AuthSessionSummary, mainId?: string): boolean {
  return !session.leftBehind && (!session.deviceId || session.deviceId === mainId);
}

export function devicesView(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly AuthSessionSummary[];
  readonly hereId: string | null;
}): DevicesView {
  const machines = input.machines.filter(
    (machine) => !isServiceMachine(machine) && !machine.leftBehind,
  );
  const sessions = input.sessions.filter(({ leftBehind }) => !leftBehind);
  const rank = (machine: MachineSummary) =>
    machine.id === input.hereId ? 0 : isHomeDevice(machine) ? 1 : 2;
  return {
    devices: [...machines]
      .sort((a, b) => rank(a) - rank(b))
      .map((machine) => ({
        machine,
        sessions: sessions.filter((session) => session.deviceId === machine.id),
        label: machine.name,
        asleep: isDeviceAsleep(machine),
        asleepDetail: deviceAsleepDetail(machine),
        temporary: isTemporaryComputer(machine),
        temporaryDetail: deviceTemporaryDetail(machine),
        status:
          deviceStoppedLabel(machine) ??
          (isHomeDevice(machine) ? deviceWords("devices.tag.main") : computerStatus(machine).label),
        thisDevice: machine.id === input.hereId,
      })),
    alsoSignedIn: sessions
      .filter((session) => isSeparateSignIn(session))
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
  };
}

export function isHomeDevice(machine: MachineSummary): boolean {
  return hostsDeployment(machine);
}

/**
 * The person's one choice for a device: Full access, Ask first or No access. Null while this viewer
 * can't see it.
 */
export function deviceChoice(machine: Pick<MachineSummary, "access">): DeviceChoice | null {
  const { access } = machine;
  if (!access) return null;
  return deviceAccess(access.policy).use ? access.preset : "none";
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
