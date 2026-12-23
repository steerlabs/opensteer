import {
  deviceAllowed,
  type DisplayInputEvent,
  type MachineSummary,
  type PhoneDisplayView,
  type PhoneScreenAccess,
  type PhoneScreenDriverSummary,
} from "@opensteer/protocol";
import { deviceReasonLabel } from "../host/device-projection.js";
import { deviceWords } from "../computers/devices-copy.js";

/**
 * A phone whose screen a Mac drives, as every client words it. Setup happens on
 * that Mac; everywhere else says where to go rather than offering a flow.
 */
export interface PhoneScreenMac {
  readonly runnerId: string;
  readonly name: string;
  /** False once screen control was disconnected or its Mac removed. */
  readonly attached: boolean;
}

export function phoneScreenMac(machine: MachineSummary): PhoneScreenMac | null {
  const display = machine.phoneDisplay;
  if (display?.setup.location !== "driver-mac") return null;
  return {
    runnerId: display.setup.driverRunnerId,
    name: display.setup.driverRunnerName,
    attached: display.driver?.role === "screen" && display.driver.attached,
  };
}

/**
 * Every Mac registered to drive this iPhone's screen, active Mac first. Falls
 * back to the single primary driver when talking to an older Host.
 */
export function phoneScreenMacs(
  machine: Pick<MachineSummary, "phoneDisplay">,
): readonly PhoneScreenDriverSummary[] {
  const display = machine.phoneDisplay;
  if (display?.setup.location !== "driver-mac") return [];
  if (display.drivers && display.drivers.length > 0) return display.drivers;
  if (display.driver?.role === "screen") {
    return [
      {
        runnerId: display.driver.runnerId,
        runnerName: display.driver.runnerName,
        generation: display.driver.generation,
        attached: display.driver.attached,
        active: true,
        online: display.driver.attached && display.control.reason?.kind !== "driver-offline",
        transport: null,
        availability: display.control,
      },
    ];
  }
  return [];
}

/** Attached Macs currently paired to drive this iPhone's screen, active first. */
export function phoneScreenAttachedMacs(
  machine: Pick<MachineSummary, "phoneDisplay">,
): readonly PhoneScreenDriverSummary[] {
  return phoneScreenMacs(machine).filter((driver) => driver.attached);
}

/** Highest screen-driver generation on this iPhone (for expectedGeneration checks). */
export function phoneScreenMaxGeneration(machine: MachineSummary): number {
  const display = machine.phoneDisplay;
  let max = display?.driver?.generation ?? 0;
  for (const driver of display?.drivers ?? []) {
    if (driver.generation > max) max = driver.generation;
  }
  return max;
}

/** Concise status label for one paired Mac row in a multi-Mac list. */
export function phoneScreenMacStatusLabel(
  driver: Pick<PhoneScreenDriverSummary, "active" | "online" | "transport">,
): string {
  if (!driver.online) return "Offline";
  if (driver.active) {
    if (driver.transport === "usb") return "Active · USB";
    if (driver.transport === "wifi") return "Active · Wi‑Fi";
    return "Active";
  }
  return "Standby";
}

function joinMacNames(names: readonly string[], conjunction: "and" | "or"): string {
  if (names.length === 0) return "one of its Macs";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} ${conjunction} ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, ${conjunction} ${names[names.length - 1]}`;
}

export interface PhoneScreenStatus {
  readonly label: string;
  /** What the person does about it, when they can. */
  readonly fix: string | null;
  readonly tone: "online" | "offline" | "waiting";
  /** Setup on the Mac is what's missing. */
  readonly needsSetup: boolean;
}

/**
 * Agents use an Android phone through its screen-control app's accessibility service, so the one
 * setting the phone can ask for is that one, said in the words Android's Settings use.
 */
export const androidAccessibilityStep =
  "Turn on Opensteer Screen Control in the phone’s Accessibility settings.";

/** Whether agents reach this phone's screen through Opensteer Screen Control, set up over USB. */
export function hasAndroidScreen(machine: Pick<MachineSummary, "phoneDisplay">): boolean {
  return machine.phoneDisplay?.setup.location === "android-usb";
}

export type PhonePlatform = "ios" | "android";

/** Which kind of phone this is: from its screen control, else from what its app reported. */
export function phonePlatform(
  machine: Pick<MachineSummary, "device" | "kind" | "phoneDisplay">,
): PhonePlatform | null {
  const display = machine.phoneDisplay;
  if (display) return display.setup.location === "driver-mac" ? "ios" : "android";
  const platform = machine.device?.platform;
  if (platform === "ios" || platform === "android") return platform;
  return machine.kind === "agent-phone" ? "android" : null;
}

/** Whether something drives the phone's screen now: one of its Macs, or its own helper. */
export function screenControlAttached(machine: Pick<MachineSummary, "phoneDisplay">): boolean {
  const display = machine.phoneDisplay;
  if (!display) return false;
  if (display.setup.location === "driver-mac") return phoneScreenAttachedMacs(machine).length > 0;
  return display.driver?.attached !== false;
}

/**
 * How screen control is turned off on a phone that keeps the Opensteer app: one command where
 * the Home serves phones whole, else an iPhone one Mac at a time. An older Home keeps no Android
 * phone without its helper, and a phone of only its screen is removed instead.
 */
export function phoneScreenTurnOff(
  machine: Pick<MachineSummary, "drivers" | "phoneDisplay">,
  unifiedPhones: boolean,
): "phone" | "each-mac" | null {
  if (!phoneHasApp(machine) || !screenControlAttached(machine)) return null;
  if (unifiedPhones) return "phone";
  return machine.phoneDisplay?.setup.location === "driver-mac" ? "each-mac" : null;
}

/**
 * What setting a phone's screen up again keeps: its approval too while one is kept (a Mac was
 * disconnected), not once screen control was turned off.
 */
export function phoneScreenKeeps(
  machine: Pick<MachineSummary, "capabilities">,
  subject = "It",
): string {
  return `${subject} keeps its name${screenApprovalKept(machine) ? ", approvals" : ""} and tab.`;
}

function screenApprovalKept(machine: Pick<MachineSummary, "capabilities">): boolean {
  return (
    machine.capabilities?.some(({ id, level }) => id === "apps" && level !== undefined) ?? false
  );
}

/** Where a phone's screen control stands, for an iPhone a Mac drives or an Android phone. */
export function phoneScreenStatus(machine: MachineSummary): PhoneScreenStatus | null {
  if (hasAndroidScreen(machine)) return androidScreenStatus(machine);
  const mac = phoneScreenMac(machine);
  const display = machine.phoneDisplay;
  if (!mac || !display) return null;
  const attached = phoneScreenAttachedMacs(machine);
  if (!mac.attached && attached.length === 0)
    return screenApprovalKept(machine)
      ? {
          label: "Not connected",
          fix: "Screen control was disconnected. Its approvals are kept for when you set it up again.",
          tone: "offline",
          needsSetup: true,
        }
      : {
          label: "Off",
          fix: "Agents can’t use this screen. Set it up again to turn it back on.",
          tone: "offline",
          needsSetup: true,
        };
  const attachedNames = attached.map((driver) => driver.runnerName);
  const multiple = attachedNames.length > 1;
  const reason = display.control.reason;
  switch (reason?.kind) {
    case undefined:
      return {
        label: deviceWords("devices.status.awake"),
        fix: null,
        tone: "online",
        needsSetup: false,
      };
    case "driver-offline":
      return {
        label: multiple
          ? attachedNames.length === 2
            ? `${attachedNames[0]} and ${attachedNames[1]} are offline`
            : `All ${attachedNames.length} of its Macs are offline`
          : `${mac.name} is offline`,
        fix: multiple
          ? `Screen control comes back when ${joinMacNames(attachedNames, "or")} is on and Opensteer is open there.`
          : `Screen control comes back when ${mac.name} is on and Opensteer is open there.`,
        tone: "offline",
        needsSetup: false,
      };
    case "driver-stopped":
      return {
        label: `Stopped on ${mac.name}`,
        fix: `Screen control comes back when they are resumed on ${mac.name}.`,
        tone: "waiting",
        needsSetup: false,
      };
    case "driver-asleep":
      return {
        label: `Asleep on ${mac.name}`,
        fix: `Screen control comes back when ${mac.name} wakes.`,
        tone: "waiting",
        needsSetup: false,
      };
    case "not-connected":
      return {
        label: "Not plugged in or not on the same Wi‑Fi",
        fix: multiple
          ? `Connect it to ${joinMacNames(attachedNames, "or")} with a cable, or join their Wi‑Fi network.`
          : `Connect it to ${mac.name} with a cable, or join the same Wi‑Fi network.`,
        tone: "offline",
        needsSetup: false,
      };
    case "locked":
      return {
        label: "Locked",
        fix: "Unlock the iPhone, or provide its passcode when you want an agent to unlock it.",
        tone: "waiting",
        needsSetup: false,
      };
    case "protected":
      return {
        label: "Can’t tell if it’s unlocked",
        fix: "Unlock the iPhone and leave its screen on.",
        tone: "waiting",
        needsSetup: false,
      };
    case "paused":
      return {
        label: "Busy",
        fix: `Another session or app on ${mac.name} is actively using this iPhone. Close it, or restart the iPhone if it stays busy.`,
        tone: "waiting",
        needsSetup: false,
      };
    case "trust-required":
      return {
        label: "Needs setup",
        fix: `Unlock your iPhone and tap Trust when it asks about ${mac.name}.`,
        tone: "waiting",
        needsSetup: true,
      };
    case "developer-mode-required":
      return {
        label: "Needs setup",
        fix: "Developer Mode is off on the iPhone. Fix setup to turn it back on.",
        tone: "waiting",
        needsSetup: true,
      };
    case "permission-required":
      return {
        label: "Needs Local Network access",
        fix: `On ${mac.name}, open System Settings › Privacy & Security › Local Network and turn on Opensteer.`,
        tone: "waiting",
        needsSetup: true,
      };
    case "setup-required":
      return {
        label: "Needs setup",
        fix: `Finish iPhone setup on ${mac.name} — Xcode or USB setup needs attention.`,
        tone: "waiting",
        needsSetup: true,
      };
    case "connecting":
    case "unreported":
      return { label: "Connecting…", fix: null, tone: "waiting", needsSetup: false };
    case "driver-update-required":
      return {
        label: `Update Opensteer on ${mac.name}`,
        fix: `Open Opensteer on ${mac.name} and install its update.`,
        tone: "waiting",
        needsSetup: false,
      };
    case "helper-unavailable":
    case "runtime-failed":
      return {
        label: `${mac.name} can’t reach it right now`,
        fix: `Unplug the iPhone and plug it back in, then unlock it. If it keeps happening, restart ${mac.name}.`,
        tone: "waiting",
        needsSetup: false,
      };
    case "unsupported":
      return {
        label: "Can’t be controlled",
        fix: "Screen control needs an iPhone with iOS 27 or later.",
        tone: "offline",
        needsSetup: false,
      };
    default:
      return { label: deviceReasonLabel(reason), fix: null, tone: "waiting", needsSetup: false };
  }
}

/** An Android phone's screen control speaks for itself, with no Mac in between. */
function androidScreenStatus(machine: MachineSummary): PhoneScreenStatus {
  const reason = machine.phoneDisplay!.control.reason;
  const name = machine.name;
  const status = (
    label: string,
    tone: PhoneScreenStatus["tone"],
    fix: string | null = null,
    needsSetup = false,
  ): PhoneScreenStatus => ({ label, fix, tone, needsSetup });
  switch (reason?.kind) {
    case undefined:
      return status(deviceWords("devices.status.awake"), "online");
    case "driver-offline":
    case "not-connected":
      return status(
        deviceWords("devices.status.asleepNow"),
        "offline",
        `Screen control comes back when ${name} is on and connected to the internet.`,
      );
    case "driver-asleep":
      return status(
        deviceWords("devices.status.asleepNow"),
        "waiting",
        `Screen control comes back when ${name} wakes.`,
      );
    case "driver-stopped":
      return status(
        "Stopped on the phone",
        "waiting",
        `Screen control comes back when it’s resumed on ${name}.`,
      );
    case "paused":
      return status("Paused", "waiting", `Screen control was paused on ${name}.`);
    case "locked":
      return status("Locked", "waiting", "Unlock the phone, or give agents its PIN to unlock it.");
    case "driver-update-required":
      return status("Needs an update", "waiting", machine.detail);
    case "permission-required":
    case "setup-required":
      return status("Needs setup", "waiting", androidAccessibilityStep, true);
    case "access-off":
      return status("Agents can’t use it", "waiting");
    case "approval-required":
      return status("Access is off", "waiting");
    case "connecting":
    case "unreported":
      return status("Connecting…", "waiting");
    default:
      return status(deviceReasonLabel(reason), "waiting");
  }
}

/** Where setup happens: the Mac that drives it, or any of the person's Macs once disconnected. */
export function phoneScreenSetupLine(
  machine: MachineSummary,
): { readonly label: string; readonly detail: string } | null {
  const mac = phoneScreenMac(machine);
  if (!mac) return null;
  return mac.attached
    ? {
        label: `Fix setup on ${mac.name}`,
        detail: `Open Opensteer on ${mac.name}, go to this iPhone’s page and choose Fix setup.`,
      }
    : {
        label: "Set up again on a Mac",
        detail: `Plug it into one of your Macs, open its page in Opensteer there and choose Set up again. ${phoneScreenKeeps(machine)}`,
      };
}

/**
 * What setting up iPhone screen control takes, said before it starts on every
 * surface. The Mac's own setup checks each one live as it goes.
 */
export const iphoneSetupNeeds = [
  {
    id: "xcode",
    title: "Xcode on the Mac",
    detail:
      "Free from the App Store. It’s over 10 GB, so the first install can take 30 minutes or more.",
  },
  {
    id: "ios",
    title: "An iPhone with iOS 27 or later",
    detail: "It doesn’t need Opensteer installed.",
  },
  {
    id: "cable",
    title: "A cable that carries data",
    detail: "Some charging cables don’t. You can add Wi‑Fi once it’s set up.",
  },
  {
    id: "passcode",
    title: "The iPhone’s passcode and about 10 minutes",
    detail: "You’ll turn on Developer Mode, which restarts the iPhone once.",
  },
] as const;
export type IphoneSetupNeed = (typeof iphoneSetupNeeds)[number]["id"];

/** Where to go when this window can't run setup: only Opensteer on the Mac can reach the iPhone. */
export const iphoneSetupOnMacSteps = [
  "Open Opensteer on the Mac the iPhone will plug into.",
  "Go to Devices and choose Add a device › Phone › Set up screen control by cable.",
  "Follow along there. Setup moves on by itself as you go.",
] as const;

/** Kept beside a ready iPhone: what keeps it usable when no one is near it. */
export const iphoneScreenKeepAwakeTip =
  "Keep it charging, and set Auto‑Lock to Never in Settings › Display & Brightness if you’ll steer it while you’re away.";

/** The two ways out, with what each keeps. */
export function phoneScreenDisconnectCopy(
  phone: string,
  mac: string,
  otherMacs: readonly string[] = [],
) {
  if (otherMacs.length > 0) {
    return {
      label: "Disconnect Mac",
      title: `Disconnect ${mac}?`,
      body: `${mac} stops controlling ${phone}. ${joinMacNames(otherMacs, "and")} can still control it when nearby.`,
      confirm: "Disconnect",
    } as const;
  }
  return {
    label: "Disconnect screen control",
    title: "Disconnect screen control?",
    body: `${mac} stops controlling ${phone}, and a task using it now loses it. ${phone} keeps its name, approvals and tab, so you can set it up again on a Mac.`,
    confirm: "Disconnect",
  } as const;
}

export function phoneScreenRemovalCopy(
  phone: string,
  mac: string,
  otherMacs: readonly string[] = [],
) {
  const macs = otherMacs.length > 0 ? joinMacNames([mac, ...otherMacs], "and") : mac;
  const pronoun = otherMacs.length > 0 ? "they control" : "it controls";
  return {
    label: "Remove this iPhone",
    title: `Remove ${phone}?`,
    body: `Your agent can no longer use it, and its approvals and tab are removed. ${macs} and any other phones ${pronoun} stay as they are. Developer Mode and Trust stay on the iPhone until you turn them off there.`,
    confirm: "Remove",
  } as const;
}

/** Whether the Opensteer app is signed in on this phone, beside any screen control. */
export function phoneHasApp(machine: Pick<MachineSummary, "drivers" | "phoneDisplay">): boolean {
  // An Android screen app that an older Home lists as the phone's own speaks for its screen only.
  return (
    machine.drivers?.some(
      (driver) =>
        driver.role === "self" &&
        driver.attached &&
        driver.runnerId !== machine.phoneDisplay?.driver?.runnerId,
    ) === true
  );
}

/**
 * What agents may do with a phone's screen, as its Home says: its Screen approval's level while
 * the switch that allows it is on, or null while it is off or not set up. "Let agents use this
 * phone" is apart from this. The switch is read from the saved access first, which a change
 * updates before the Home lists the phone again.
 */
export function phoneScreenAccess(
  machine: Pick<MachineSummary, "access" | "capabilities" | "phoneDisplay">,
): PhoneScreenAccess {
  const screen = machine.phoneDisplay
    ? machine.capabilities?.find(({ id }) => id === "apps")
    : undefined;
  const on = machine.access ? deviceAllowed(machine.access.policy).apps : screen?.allowed;
  return on && screen?.level ? screen.level : null;
}

/** What agents may do on a phone's screen; "none" keeps it set up but off. */
export type PhoneScreenChoice = NonNullable<PhoneScreenAccess> | "none";

/** What agents may do on a phone's screen, from off up, in the words every surface uses. */
export const phoneScreenChoices: readonly {
  readonly value: PhoneScreenChoice;
  readonly label: string;
  readonly detail: string;
}[] = [
  { value: "none", label: "Off", detail: "Stays set up, but off until you turn it on." },
  { value: "read", label: "View only", detail: "Agents can see the screen but not touch it." },
  {
    value: "read-write",
    label: "View and control",
    detail: "Agents can see the screen, tap and type.",
  },
];

/** Turning screen control off on a phone that keeps the Opensteer app. */
export function phoneScreenTurnOffCopy(phone: string) {
  return {
    label: "Turn off screen control",
    detail: "Keeps the Opensteer app signed in.",
    title: "Turn off screen control?",
    body: `Agents will no longer see or tap ${phone}’s screen. The Opensteer app stays signed in on ${phone}. You can set it up again any time.`,
    confirm: "Turn off screen control",
  } as const;
}

/** Removing a phone: everything on it stops, said for what it has. */
export function phoneRemovalCopy(input: {
  readonly name: string;
  readonly deploymentName: string;
  readonly app: boolean;
  readonly screen: boolean;
  readonly ios: boolean;
}) {
  const { name } = input;
  const stops = input.app
    ? `Signs the Opensteer app out on ${name}${input.screen ? " and turns off screen control" : ""}`
    : `Turns off screen control and removes ${name} from ${input.deploymentName}`;
  return {
    label: "Remove phone",
    detail: `${input.app ? `Signs out the Opensteer app${input.screen ? " and turns off screen control" : ""}` : "Turns off screen control and removes it"}.`,
    title: `Remove ${name}?`,
    body: [
      `${stops}.`,
      "Agents lose access right away, and its approvals and tab are removed.",
      input.ios && input.screen
        ? "Developer Mode and Trust stay on the iPhone until you turn them off there."
        : null,
    ]
      .filter((part): part is string => part !== null)
      .join(" "),
    confirm: "Remove phone",
  } as const;
}

export type PhoneNavigationTo = Extract<DisplayInputEvent, { kind: "nav" }>["to"];
const viewerNavigation: readonly PhoneNavigationTo[] = ["back", "home", "recents", "notifications"];

/** The buttons the Host advertises for this phone that the display wire can carry, in its order. */
export function phoneViewerNavigation(
  phone: PhoneDisplayView | null,
): readonly { readonly to: PhoneNavigationTo; readonly label: string }[] {
  if (!phone?.actions.includes("navigate")) return [];
  return phone.navigationButtons.flatMap(({ id, label }) =>
    viewerNavigation.includes(id as PhoneNavigationTo)
      ? [{ to: id as PhoneNavigationTo, label }]
      : [],
  );
}

/** Whether the viewer may offer Wake or Lock: the stream must allow it and the Host advertise it. */
export function phoneViewerPower(phone: PhoneDisplayView | null, action: "wake" | "lock"): boolean {
  if (phone === null) return true;
  return action === "wake" ? phone.wake : phone.lock === true;
}

export function phoneScreenUnavailableWords(phone: string): string {
  return `Live view isn’t available for ${phone} yet.`;
}
