export { cancelDeviceSetup } from "@opensteer/client/computers";
import { deviceAccess, type DeviceInitialAccess, type MachineSummary } from "@opensteer/protocol";
import {
  computerStatus,
  deviceCapabilityLabels,
  deviceCapabilityName,
  deviceWords,
  hostsDeployment,
  deviceStoppedLabel,
  isDeviceAsleep,
  type DeviceCapability,
} from "@opensteer/client/computers";
import { phoneHasApp, phoneScreenStatus } from "@opensteer/client/integrations";

export type { DeviceCapability };

export const capabilityLabel = deviceCapabilityLabels;
export { deviceCapabilityName as capabilityName };

/** The setup screen's words, about the Mac the person is sitting at. */
export const capabilityDetailHere: Readonly<Record<DeviceCapability, string>> = {
  browser: "Open and use tabs on this Mac",
  apps: deviceWords("devices.switch.appsDetail"),
  files: deviceWords("devices.switch.filesDetail"),
  commands: deviceWords("devices.switch.commandsDetail"),
  agents: deviceWords("devices.switch.agentsDetail"),
};

/** An allowed capability that still waits for macOS's own permission on that Mac. */
export function waitingForMacos(machine: MachineSummary, id: string): boolean {
  if (machine.device?.platform !== "macos") return false;
  if (id === "apps") return machine.computerUse?.state === "permission-required";
  if (id === "files") return machine.fullDiskAccess === false;
  return false;
}

/**
 * What setup actually left switched on: the Host's stored policy once it lists
 * this device, else the person's choices only where the Host took them. Null
 * while that is unknown, so Ready never claims a choice an older Host dropped.
 */
export function appliedSetupAccess(input: {
  readonly machine: MachineSummary | null;
  readonly chosen: DeviceInitialAccess | null;
  readonly devicesAvailable: boolean;
}): DeviceInitialAccess | null {
  const policy = input.machine?.access?.policy;
  if (policy) return deviceAccess(policy);
  return input.devicesAvailable ? input.chosen : null;
}

/** "Online", "Offline · last seen Tuesday", or the main computer's role, in one line. */
export function deviceStatusLine(machine: MachineSummary, now = new Date()): string {
  if (hostsDeployment(machine)) return deviceWords("devices.section.main");
  // A phone with the Opensteer app is as the phone is; its screen has its own section.
  const screen = phoneHasApp(machine) ? null : phoneScreenStatus(machine);
  if (screen) return screen.label;
  const stopped = deviceStoppedLabel(machine, now);
  if (stopped) return stopped;
  if (machine.status === "online") return "Online";
  if (machine.status === "pending")
    return machine.expiresAt
      ? `Setting up · expires ${expiryWords(new Date(machine.expiresAt), now)}`
      : "Setting up";
  if (machine.status !== "offline") return "Needs an update";
  if (isDeviceAsleep(machine)) return computerStatus(machine, now).label;
  if (!machine.lastSeenAt) return "Offline";
  return `Offline · last seen ${lastSeenWords(new Date(machine.lastSeenAt), now)}`;
}

function expiryWords(at: Date, now: Date): string {
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (at.toDateString() === now.toDateString()) return `at ${time}`;
  return `${at.toLocaleDateString(undefined, { weekday: "long" })} at ${time}`;
}

/** A row the Host lists before any device redeemed its token: only its setup can be cancelled. */
export function pendingEnrollmentId(machine: MachineSummary): string | null {
  return machine.status === "pending" ? machine.enrollmentId : null;
}

function lastSeenWords(seen: Date, now: Date): string {
  const day = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(seen)) / 86_400_000);
  if (days <= 0)
    return `at ${seen.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  if (days === 1) return "yesterday";
  if (days < 7) return seen.toLocaleDateString(undefined, { weekday: "long" });
  return seen.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
