import {
  computerUseMacPermissions,
  type DevicePermissionsMap,
  type MacPermission,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";

/** Takes the person to what a device's own system still keeps off, on that device. */
export const turnOnLabel = "Turn on";

/** How something reads that macOS keeps off. */
export const offInMacos = "Off in macOS";

/** Where it is turned on, for someone who isn't at that device. */
export const turnOnFrom = (deviceName: string) => `Turn it on from ${deviceName}.`;

/** The same, for a task waiting on it. */
export const finishOn = (deviceName: string) => `Finish this on ${deviceName}.`;

/** The same, for a device that is asleep: there is nothing to do but wait. */
export const goesOnWhenAwake = "The task goes on when it wakes.";

/** What macOS keeps from files and commands until Full Disk Access is on. */
export const macBlocksFolders = "macOS blocks some folders";

/** Said wherever Opensteer itself is given Full Disk Access: a plugin reads only what is its own. */
export const fullDiskAccessMeans =
  "Agents that run commands can then also read Messages and other private files.";

/** Where those folders are allowed, for someone who isn't at that device. */
export const allowFoldersFrom = (deviceName: string) => `Allow them from ${deviceName}.`;

/**
 * What a device's own system allows, as it last said. A Linux desktop that asks what to share each
 * session says so with its driver's remedy instead of a permission of its own.
 */
export function devicePermissionsOf(
  machine: Pick<MachineSummary, "computerUse" | "facts">,
): DevicePermissionsMap {
  const asksToShare = machine.computerUse?.desktop?.remedyCodes.includes("linux-portal-screencast");
  return {
    ...machine.facts?.permissions,
    ...(asksToShare ? { "screen-recording": "requestable" as const } : {}),
  };
}

/** What controlling a computer's apps takes of its system. */
export const appsPermissions: readonly MacPermission[] = computerUseMacPermissions;

/** What files and commands take of macOS to reach everything its person can. */
export const filesPermissions: readonly MacPermission[] = ["full-disk-access"];
