import {
  deviceAsleepDetail,
  computerRemovalCopy,
  phoneRemovalWithProfiles,
  deviceTemporaryDetail,
  isHomeDevice,
  isPhoneMachine,
} from "@opensteer/client/computers";
import type { HostSnapshot } from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";

export { deviceAsleepDetail, deviceTemporaryDetail, isHomeDevice as isHome };

/** Whether the Home said which devices it has; until then none is missing. */
export const selectMachinesLoaded = (snapshot: HostSnapshot) =>
  snapshot.loadedResources.includes("machine");

export interface DeviceRemoval {
  readonly label: string;
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
}

/**
 * Another device's one way out, said for what it has: another phone says whether its app, its
 * screen control or both stop. This phone signs itself out instead (`confirmPhoneLeaves`).
 */
export function deviceRemoval(
  machine: Pick<
    MachineSummary,
    | "id"
    | "name"
    | "status"
    | "selfRunnerId"
    | "capabilities"
    | "kind"
    | "ownership"
    | "revocable"
    | "device"
    | "drivers"
    | "phoneDisplay"
  >,
  options: {
    readonly profiles: Parameters<typeof computerRemovalCopy>[0]["profiles"];
    readonly environments?: Parameters<typeof computerRemovalCopy>[0]["environments"];
    /** The Opensteer the device is in, named where a phone stays in it or leaves it. */
    readonly deploymentName?: string;
  },
): DeviceRemoval | null {
  if (machine.kind === "home" || !machine.revocable) return null;
  const { label, title, body, confirm } = isPhoneMachine(machine)
    ? phoneRemovalWithProfiles(
        machine,
        options.profiles,
        options.deploymentName ?? "this Opensteer",
      )
    : computerRemovalCopy({
        machine,
        thisDevice: false,
        profiles: options.profiles,
        environments: options.environments,
      });
  return { label, title, message: body, confirm };
}
