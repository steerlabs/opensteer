export { cancelDeviceSetup } from "@opensteer/client/computers";
import type { MachineSummary } from "@opensteer/protocol";
import {
  computerStatus,
  deviceWords,
  hostsDeployment,
  deviceStoppedLabel,
} from "@opensteer/client/computers";
import { phoneHasApp, phoneScreenStatus } from "@opensteer/client/integrations";

/** "Awake", "Asleep · seen 2h", or that it runs your agents, in one line. */
export function deviceStatusLine(machine: MachineSummary, now = new Date()): string {
  if (hostsDeployment(machine)) return deviceWords("devices.tag.main");
  if (machine.refused) return machine.refused;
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
  return computerStatus(machine, now).label;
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
