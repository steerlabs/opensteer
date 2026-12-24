import type { AgentGrantCoveringResource } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { agentWords } from "./connected-agents-copy.js";
import { machineSelfRunnerId } from "./device-projection.js";

/**
 * The names the screens give a grant's covering resources (`device`, `device-apps`,
 * `guest-browser`). What one covers, the Home decides (`agentGrantAccess`).
 */

/** One of the person's devices, as a client reads it for a grant. */
export interface GrantDevice {
  readonly id: string;
  readonly name: string;
  /** A computer holds profiles, apps and a Guest browser; a phone, its screen and its data. */
  readonly kind: "computer" | "phone";
  /** The Runner that is this device's own: a profile whose home it is lives here. */
  readonly selfRunnerId: string | null;
}

/** The person's devices from the snapshot's device list. */
export function grantDevices(machines: readonly MachineSummary[]): readonly GrantDevice[] {
  return machines.map((machine) => ({
    id: machine.id,
    name: machine.name,
    kind: machine.kind === "phone" || machine.kind === "agent-phone" ? "phone" : "computer",
    selfRunnerId: machineSelfRunnerId(machine),
  }));
}

/**
 * A covering resource's name: "Everything on Work Mac"; on a device not in the list, a removed
 * one; with no device list in hand (null), just "a device".
 */
export function coveringResourceLabel(
  covering: AgentGrantCoveringResource,
  devices: readonly GrantDevice[] | null,
): string {
  const device =
    devices === null
      ? agentWords("grant.someDevice")
      : (devices.find(({ id }) => id === covering.deviceId)?.name ??
        agentWords("grant.removedDevice"));
  return agentWords(
    covering.kind === "device"
      ? "grant.device"
      : covering.kind === "device-apps"
        ? "grant.deviceApps"
        : "grant.guestBrowser",
    { device },
  );
}
