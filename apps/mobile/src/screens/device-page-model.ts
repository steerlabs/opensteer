import {
  deviceAsleepDetail,
  deviceRemovalImpact,
  deviceTemporaryDetail,
  isHomeDevice,
  isPhoneMachine,
} from "@opensteer/client/computers";
import {
  phoneHasApp,
  phonePlatform,
  phoneRemovalCopy,
  screenControlAttached,
} from "@opensteer/client/integrations";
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
    readonly profiles: Parameters<typeof deviceRemovalImpact>[1];
    readonly environments?: Parameters<typeof deviceRemovalImpact>[2];
    /** The Opensteer the device is in, named where a phone stays in it or leaves it. */
    readonly deploymentName?: string;
  },
): DeviceRemoval | null {
  if (machine.kind === "home" || !machine.revocable) return null;
  const phone = isPhoneMachine(machine);
  const screen = phone && screenControlAttached(machine);
  const deployment = options.deploymentName ?? "this Opensteer";
  const away = machine.status === "online" ? null : "It finishes the next time it connects.";
  const app = phone && phoneHasApp(machine);
  if (app || screen) {
    const copy = phoneRemovalCopy({
      name: machine.name,
      deploymentName: deployment,
      app,
      screen,
      ios: phonePlatform(machine) === "ios",
    });
    return {
      label: copy.label,
      title: copy.title,
      message: sentences([
        copy.body,
        away,
        // Only the Opensteer app keeps browser profiles on a phone.
        app ? deviceRemovalImpact(machine, options.profiles, options.environments) : null,
      ]),
      confirm: copy.confirm,
    };
  }
  return {
    label: "Remove",
    title: `Remove ${machine.name}?`,
    message: sentences([
      "It is signed out and agents can't use it.",
      away,
      deviceRemovalImpact(machine, options.profiles, options.environments),
    ]),
    confirm: "Remove",
  };
}

function sentences(parts: readonly (string | null)[]): string {
  return parts.filter((part): part is string => part !== null).join(" ");
}
