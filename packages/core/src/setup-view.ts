import type { DeviceFacts, DevicePermissionKey, DevicePermissionState } from "./device-facts.js";
import { devicePermissionLabel } from "./device-facts.js";

/** `mac`: the person's own computer holds the Home, whatever it runs. `linux`: a Linux server. */
export type SetupHomeKind = "mac" | "cloud" | "linux";
export type SetupViewerSurface = "mac" | "web" | "phone";

export type SetupViewSectionId =
  "ready" | "recommended" | "moreWays" | "moreDevices" | "askedWhenNeeded";

export type SetupRowTarget =
  | "ai"
  | "devices"
  | "add-mac"
  | "phone"
  | "chrome"
  | "plugins"
  | "messaging"
  | "connected-agents"
  | "automations"
  | "passwords"
  | "device";

export type SetupRowStatus = "ready" | "available" | "attention" | "on-demand";

export interface SetupViewRow {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly status: SetupRowStatus;
  readonly statusLabel: string;
  readonly target: SetupRowTarget;
  readonly deviceId?: string;
  readonly anchor?: string;
  /** Shown as a calm note when an item belongs on a Mac or Mac Home only. */
  readonly locationNote?: string | null;
}

export interface SetupViewSection {
  readonly id: SetupViewSectionId;
  readonly title: string;
  readonly subtitle?: string;
  readonly rows: readonly SetupViewRow[];
}

export interface SetupViewHarnessInput {
  readonly id: string;
  readonly name: string;
  readonly ready: boolean;
}

export interface SetupViewMachineInput {
  readonly id: string;
  readonly name: string;
  readonly platform?: string | null;
  readonly status: string;
  readonly isHome?: boolean;
  readonly asleep?: boolean;
  readonly isPhone?: boolean;
  readonly facts?: DeviceFacts | null;
}

export interface SetupViewInput {
  readonly homeKind: SetupHomeKind;
  readonly viewer: SetupViewerSurface;
  readonly harnesses: readonly SetupViewHarnessInput[];
  readonly machines: readonly SetupViewMachineInput[];
  readonly hasPhoneSession?: boolean;
  readonly chromeConnectedCount?: number;
  readonly passwordsAvailable?: boolean | null;
  readonly pluginCount?: number;
  readonly messagingChannelCount?: number;
  readonly connectedAgentCount?: number;
  readonly automationCount?: number;
}

export interface SetupView {
  readonly homeKind: SetupHomeKind;
  readonly viewer: SetupViewerSurface;
  readonly sections: readonly SetupViewSection[];
}

const MAC_ON_DEMAND_PERMISSIONS: readonly DevicePermissionKey[] = [
  "accessibility",
  "screen-recording",
  "full-disk-access",
];

function isMacMachine(machine: SetupViewMachineInput): boolean {
  if (machine.isPhone) return false;
  const platform = machine.platform?.toLowerCase() ?? "";
  return platform === "macos" || platform === "darwin";
}

/** The Home row of the person's own computer, by what it runs. */
function homeComputerDetail(platform: string | null | undefined): string {
  switch (platform?.toLowerCase()) {
    case "windows":
      return "This PC · Home";
    case "linux":
      return "This computer · Home";
    default:
      return "This Mac · Home";
  }
}

function isPhoneMachine(machine: SetupViewMachineInput): boolean {
  if (machine.isPhone) return true;
  const platform = machine.platform?.toLowerCase() ?? "";
  return platform === "ios" || platform === "android";
}

function formatMacPermission(state: DevicePermissionState | undefined): {
  readonly status: SetupRowStatus;
  readonly statusLabel: string;
  readonly detail: string;
} {
  switch (state) {
    case "granted":
      return {
        status: "ready",
        statusLabel: "Allowed",
        detail: "Allowed in System Settings",
      };
    case "needs_restart":
      return {
        status: "attention",
        statusLabel: "Restart Opensteer",
        detail: "Allowed in System Settings; reopen Opensteer to apply",
      };
    case "stale":
      return {
        status: "attention",
        statusLabel: "Needs re-toggle",
        detail: "Toggle off and back on in System Settings after an update",
      };
    default:
      return {
        status: "on-demand",
        statusLabel: "Asked when needed",
        detail: "Asked the first time a task needs it",
      };
  }
}

/**
 * Pure Setup View shared by Web and Mobile under Settings → "Set up Opensteer".
 *
 * Shows what is already working, what is worth connecting next, additional ways to use Opensteer,
 * more devices, and OS permissions (shown factually as "Asked when needed" — never a checklist).
 */
export function computeSetupView(input: SetupViewInput): SetupView {
  const macNote = input.viewer === "phone" ? "On your Mac" : null;
  const readyHarnesses = input.harnesses.filter((harness) => harness.ready);
  const macMachines = input.machines.filter(isMacMachine);
  const nonHomeMacs = macMachines.filter((machine) => !machine.isHome);
  const phoneMachines = input.machines.filter(isPhoneMachine);
  const hasPhone = input.hasPhoneSession === true || phoneMachines.length > 0;
  const chromeConnectedCount = input.chromeConnectedCount ?? 0;
  const pluginCount = input.pluginCount ?? 0;
  const messagingChannelCount = input.messagingChannelCount ?? 0;
  const connectedAgentCount = input.connectedAgentCount ?? 0;
  const automationCount = input.automationCount ?? 0;

  const readyRows: SetupViewRow[] = [];
  if (readyHarnesses.length > 0) {
    const names = readyHarnesses.map((harness) => harness.name);
    readyRows.push({
      id: "ready-ai",
      title: "AI accounts",
      detail: names.join(", "),
      status: "ready",
      statusLabel: "Ready",
      target: "ai",
    });
  }

  for (const machine of input.machines) {
    if (machine.status === "pending") continue;
    const machineDetail = machine.isHome
      ? input.homeKind === "cloud"
        ? "Cloud Computer · Home"
        : input.homeKind === "linux"
          ? "Linux server · Home"
          : homeComputerDetail(machine.platform)
      : machine.asleep
        ? "Asleep · wakes when used"
        : machine.status === "online"
          ? "Connected"
          : "Offline";
    readyRows.push({
      id: `ready-device:${machine.id}`,
      title: machine.name,
      detail: machineDetail,
      status: machine.asleep ? "attention" : machine.status === "online" ? "ready" : "available",
      statusLabel: machine.asleep ? "Asleep" : machine.status === "online" ? "Ready" : "Offline",
      target: "device",
      deviceId: machine.id,
    });
  }

  if (chromeConnectedCount > 0) {
    readyRows.push({
      id: "ready-chrome",
      title: "Chrome",
      detail:
        chromeConnectedCount === 1
          ? "1 Chrome profile connected"
          : `${chromeConnectedCount} Chrome profiles connected`,
      status: "ready",
      statusLabel: "Ready",
      target: "chrome",
      anchor: "chrome",
      locationNote: macNote,
    });
  }

  if (pluginCount > 0) {
    readyRows.push({
      id: "ready-plugins",
      title: "Plugins",
      detail: pluginCount === 1 ? "1 plugin connected" : `${pluginCount} plugins connected`,
      status: "ready",
      statusLabel: "Ready",
      target: "plugins",
      anchor: "plugins",
    });
  }

  const recommendedRows: SetupViewRow[] = [];
  if (readyHarnesses.length === 0) {
    recommendedRows.push({
      id: "rec-ai",
      title: "Connect an AI account",
      detail: "Sign in to Claude, ChatGPT, or another AI you already pay for",
      status: "attention",
      statusLabel: "Set up",
      target: "ai",
      anchor: "ai",
    });
  }

  if (input.homeKind === "cloud" && nonHomeMacs.length === 0) {
    recommendedRows.push({
      id: "rec-add-mac",
      title: "Add your Mac",
      detail: "Let tasks use your Mac’s browser, Mac apps, and files while Home stays in the cloud",
      status: "available",
      statusLabel: "Add",
      target: "add-mac",
      anchor: "add-mac",
      locationNote: macNote,
    });
  }

  if (!hasPhone) {
    recommendedRows.push({
      id: "rec-phone",
      title: "Add your phone",
      detail: "Watch tasks, answer asks, and stop work from your phone",
      status: "available",
      statusLabel: "Add",
      target: "phone",
      anchor: "phone",
    });
  }

  if (chromeConnectedCount === 0) {
    recommendedRows.push({
      id: "rec-chrome",
      title: "Connect Chrome",
      detail: "Use sign-ins from the Chrome you already use",
      status: "available",
      statusLabel: "Connect",
      target: "chrome",
      anchor: "chrome",
      locationNote: macNote,
    });
  }

  if (pluginCount === 0) {
    recommendedRows.push({
      id: "rec-plugins",
      title: "Connect a plugin",
      detail: "Add tools and skills for your tasks",
      status: "available",
      statusLabel: "Browse",
      target: "plugins",
      anchor: "plugins",
    });
  }

  const moreWaysRows: SetupViewRow[] = [
    {
      id: "more-messaging",
      title: "Messaging",
      detail:
        messagingChannelCount > 0
          ? messagingChannelCount === 1
            ? "1 channel connected"
            : `${messagingChannelCount} channels connected`
          : "Message Opensteer from Telegram, Slack, and other channels",
      status: messagingChannelCount > 0 ? "ready" : "available",
      statusLabel: messagingChannelCount > 0 ? "Connected" : "Set up",
      target: "messaging",
      anchor: "messaging",
    },
    {
      id: "more-connected-agents",
      title: "Connected agents",
      detail:
        connectedAgentCount > 0
          ? connectedAgentCount === 1
            ? "1 connected agent"
            : `${connectedAgentCount} connected agents`
          : "Let connected agents reach only the devices and tools you allow",
      status: connectedAgentCount > 0 ? "ready" : "available",
      statusLabel: connectedAgentCount > 0 ? "Connected" : "Connect",
      target: "connected-agents",
      anchor: "connected-agents",
    },
    {
      id: "more-automations",
      title: "Automations",
      detail:
        automationCount > 0
          ? automationCount === 1
            ? "1 automation active"
            : `${automationCount} automations active`
          : "Run tasks on a schedule or when events arrive",
      status: automationCount > 0 ? "ready" : "available",
      statusLabel: automationCount > 0 ? "Active" : "Open",
      target: "automations",
      anchor: "automations",
    },
    {
      id: "more-passwords",
      title: "Saved logins",
      detail:
        input.homeKind === "cloud"
          ? "Saved logins stay on a Mac Home and are never filled in a Cloud Computer browser"
          : input.passwordsAvailable === true
            ? "Available on this Mac to fill into pages when you approve"
            : "Connect your Mac password vault to fill logins into pages on your Mac",
      status:
        input.homeKind === "cloud"
          ? "on-demand"
          : input.passwordsAvailable === true
            ? "ready"
            : "available",
      statusLabel:
        input.homeKind === "cloud"
          ? "Mac Home only"
          : input.passwordsAvailable === true
            ? "Ready"
            : "Set up",
      target: "passwords",
      anchor: "passwords",
      locationNote: input.homeKind === "cloud" ? "Mac Home only" : macNote,
    },
  ];

  const moreDevicesRows: SetupViewRow[] = [
    {
      id: "device-linux",
      title: "Linux server",
      detail: "Add a Linux computer with Browser and Files enabled by default",
      status: "available",
      statusLabel: "Add",
      target: "devices",
      anchor: "linux",
    },
    {
      id: "device-iphone-screen",
      title: "iPhone screen control",
      detail: "Let tasks view and control an iPhone connected to your Mac",
      status: "available",
      statusLabel: "Set up",
      target: "devices",
      anchor: "iphone-screen",
      locationNote: macNote,
    },
    {
      id: "device-android-phone",
      title: "Android Agent Phone",
      detail: "Pair a dedicated Android phone over USB or Wi-Fi",
      status: "available",
      statusLabel: "Set up",
      target: "devices",
      anchor: "android-phone",
    },
  ];

  const askedWhenNeededRows: SetupViewRow[] = [];
  for (const mac of macMachines) {
    const permissions = mac.facts?.permissions ?? {};
    for (const permission of MAC_ON_DEMAND_PERMISSIONS) {
      const formatted = formatMacPermission(permissions[permission]);
      askedWhenNeededRows.push({
        id: `perm:${mac.id}:${permission}`,
        title:
          macMachines.length > 1
            ? `${devicePermissionLabel(permission)} · ${mac.name}`
            : devicePermissionLabel(permission),
        detail: formatted.detail,
        status: formatted.status,
        statusLabel: formatted.statusLabel,
        target: "device",
        deviceId: mac.id,
        locationNote: macNote,
      });
    }
  }

  askedWhenNeededRows.push({
    id: "perm:ios-data-apps",
    title: "iPhone Calendar, Contacts, and Reminders",
    detail: "Off by default and asked only the first time a task needs them",
    status: "on-demand",
    statusLabel: "Asked when needed",
    target: "devices",
  });

  const sections: SetupViewSection[] = [
    ...(readyRows.length > 0
      ? [
          {
            id: "ready" as const,
            title: "Ready",
            rows: readyRows,
          },
        ]
      : []),
    ...(recommendedRows.length > 0
      ? [
          {
            id: "recommended" as const,
            title: "Recommended next",
            rows: recommendedRows,
          },
        ]
      : []),
    {
      id: "moreWays",
      title: "More ways to use Opensteer",
      rows: moreWaysRows,
    },
    {
      id: "moreDevices",
      title: "More devices",
      rows: moreDevicesRows,
    },
    {
      id: "askedWhenNeeded",
      title: "Asked when needed",
      subtitle: "Opensteer asks for these only the first time a task needs them.",
      rows: askedWhenNeededRows,
    },
  ];

  return {
    homeKind: input.homeKind,
    viewer: input.viewer,
    sections,
  };
}
