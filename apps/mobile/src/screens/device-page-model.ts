import {
  deviceAsleepDetail,
  deviceCapabilitiesView,
  deviceRemovalImpact,
  deviceTemporaryDetail,
  deviceWords,
  homeKeptWords,
  isHomeDevice,
  isPhoneMachine,
  type DeviceAllowedRow,
  type HomeKind,
} from "@opensteer/client/computers";
import {
  phoneHasApp,
  phonePlatform,
  phoneRemovalCopy,
  screenControlAttached,
} from "@opensteer/client/integrations";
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

export interface DeviceRemoval {
  readonly label: string;
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
}

/**
 * A device's one way out, said for what it has. This phone signs its app out, and while its
 * screen control is on it stays listed with that only; another phone says whether its app, its
 * screen control or both stop.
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
    readonly thisDevice: boolean;
    readonly noun: string;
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
  if (options.thisDevice)
    return screen
      ? {
          label: "Sign out",
          title: "Sign out of Opensteer?",
          message: `Screen control stays on, so ${machine.name} stays in ${deployment} with screen control only. Browser profiles kept here are deleted.`,
          confirm: "Sign out",
        }
      : {
          label: `Sign out and remove this ${options.noun}`,
          title: `Sign out and remove this ${options.noun}?`,
          message: `Agents can no longer use this ${options.noun}. Browser profiles kept here are deleted.`,
          confirm: "Sign out and remove",
        };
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

/**
 * What signing out of Opensteer on this phone does to it in every Opensteer it is in: it leaves
 * your devices, and one with screen control set up stays there with screen control only.
 */
export function phoneSignsOut(noun: string): string {
  return `This ${noun} is removed from your devices, unless screen control is set up on it.`;
}

/**
 * What signing this phone's app out of an Opensteer does to the phone there: screen control set
 * up there keeps it listed. `screen` is undefined where that Home can't be read now.
 */
export function phoneLeaves(noun: string, deploymentName: string, screen?: boolean): string {
  const profiles = `Browser profiles kept on this ${noun} for it are deleted.`;
  if (screen === true)
    return `Screen control stays on, so this ${noun} stays in ${deploymentName} with screen control only. ${profiles}`;
  if (screen === false) return `This ${noun} is removed from ${deploymentName}. ${profiles}`;
  return `The Opensteer app on this ${noun} signs out of ${deploymentName}. If screen control is set up there, the ${noun} stays with screen control only. ${profiles}`;
}
