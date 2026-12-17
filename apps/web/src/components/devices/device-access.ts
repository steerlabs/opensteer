export { cancelDeviceSetup } from "@opensteer/client/computers";
import type { MachineSummary } from "@opensteer/protocol";
import {
  computerStatus,
  deviceCapabilityName,
  deviceWords,
  hostsDeployment,
  deviceStoppedLabel,
  isComputerMachine,
  isDeviceAsleep,
  type DeviceCapability,
} from "@opensteer/client/computers";
import { phoneHasApp, phoneScreenStatus } from "@opensteer/client/integrations";

export type { DeviceCapability };

export { deviceCapabilityName as capabilityName };

/** An allowed capability that still waits for macOS's own permission on that Mac. */
export function waitingForMacos(machine: MachineSummary, id: string): boolean {
  if (machine.device?.platform !== "macos") return false;
  if (id === "apps") return machine.computerUse?.state === "permission-required";
  if (id === "files") return machine.fullDiskAccess === false;
  return false;
}

/** "Awake", "Asleep · seen 2h", a phone's "Online", or that it runs your agents, in one line. */
export function deviceStatusLine(machine: MachineSummary, now = new Date()): string {
  if (hostsDeployment(machine)) return deviceWords("devices.tag.main");
  // A phone with the Opensteer app is as the phone is; its screen has its own section.
  const screen = phoneHasApp(machine) ? null : phoneScreenStatus(machine);
  if (screen) return screen.label;
  const stopped = deviceStoppedLabel(machine, now);
  if (stopped) return stopped;
  if (machine.status === "online") return computerStatus(machine, now).label;
  if (machine.status === "pending")
    return machine.expiresAt
      ? `Setting up · expires ${expiryWords(new Date(machine.expiresAt), now)}`
      : "Setting up";
  if (machine.status !== "offline") return "Needs an update";
  if (isComputerMachine(machine) || isDeviceAsleep(machine))
    return computerStatus(machine, now).label;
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
