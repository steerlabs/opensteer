import {
  deviceAsleepDetail,
  deviceCapabilitiesView,
  deviceRemovalImpact,
  deviceTemporaryDetail,
  deviceWords,
  homeKeptWords,
  isHomeDevice,
  type DeviceAllowedRow,
  type HomeKind,
} from "@opensteer/client/computers";
import type { MachineAccessReach, MachineSummary } from "@opensteer/protocol";

export { deviceAsleepDetail, deviceTemporaryDetail, isHomeDevice as isHome };

/** A device page's Agents section: the one switch, what is allowed, and the words under it. */
export interface DeviceAgentsView {
  /** "Let agents use this iPhone"; null on the main computer, which has no switch. */
  readonly use: { readonly title: string; readonly detail: string; readonly value: boolean } | null;
  readonly allowed: readonly DeviceAllowedRow[];
  /** What is set up on the device itself, such as an iPhone's Screen, with how. */
  readonly setUp: readonly {
    readonly id: string;
    readonly name: string;
    readonly detail: string;
  }[];
  /** Not yet, the main computer's protected line, and why nothing here can change, if so. */
  readonly footer: string | null;
}

export function deviceAgents(
  machine: MachineSummary,
  options: {
    /** What the Home is, so its footer never calls a server or Cloud Computer a Mac. */
    readonly homeKind?: HomeKind;
  } = {},
): DeviceAgentsView {
  const view = deviceCapabilitiesView(machine);
  const why = isHomeDevice(machine)
    ? homeKeptWords(options.homeKind ?? "mac")
    : !machine.access?.policy
      ? machine.status === "pending"
        ? "What agents can use here appears once this device has connected."
        : "Update Opensteer on your Mac to change what agents can use here."
      : null;
  const footer = [
    view.notYet,
    view.protectedLine,
    why,
    view.use ? deviceWords("devices.switch.footer") : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" ");
  return {
    use: view.use ? { title: view.use.label, detail: view.summary, value: view.use.on } : null,
    allowed: view.allowed,
    setUp: view.setUp,
    footer: footer === "" ? null : footer,
  };
}

export type DeviceReach = MachineAccessReach;

/** Who may use Run commands and shared folders on a computer: the choices the Host reads today. */
export function deviceReachChoices(access: {
  readonly ownerReachAvailable: boolean;
}): readonly { readonly value: DeviceReach; readonly label: string }[] {
  return [
    { value: "nobody", label: deviceWords("devices.reach.nobody") },
    ...(access.ownerReachAvailable
      ? [{ value: "owner" as const, label: deviceWords("devices.reach.owner") }]
      : []),
    { value: "deployment", label: deviceWords("devices.reach.deployment") },
  ];
}

export function deviceRemoval(
  machine: Pick<
    MachineSummary,
    "id" | "name" | "status" | "selfRunnerId" | "capabilities" | "kind" | "ownership" | "revocable"
  >,
  options: {
    readonly thisDevice: boolean;
    readonly noun: string;
    readonly profiles: Parameters<typeof deviceRemovalImpact>[1];
    readonly environments?: Parameters<typeof deviceRemovalImpact>[2];
  },
): { readonly label: string; readonly title: string; readonly message: string } | null {
  if (machine.kind === "home" || !machine.revocable) return null;
  if (options.thisDevice)
    return {
      label: `Sign out and remove this ${options.noun}`,
      title: `Sign out and remove this ${options.noun}?`,
      message: `Agents can no longer use this ${options.noun}. Browser profiles kept here are deleted.`,
    };
  return {
    label: "Remove",
    title: `Remove ${machine.name}?`,
    message: [
      "It is signed out and agents can't use it.",
      machine.status === "online" ? null : "It finishes the next time it connects.",
      deviceRemovalImpact(machine, options.profiles, options.environments),
    ]
      .filter((part): part is string => part !== null)
      .join(" "),
  };
}

export function phoneLeaves(noun: string, deploymentName: string): string {
  return `This ${noun} is removed from ${deploymentName}. Browser profiles kept on this ${noun} for it are deleted.`;
}
