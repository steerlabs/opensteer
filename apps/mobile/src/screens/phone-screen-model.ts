import { isPhoneMachine, phoneNoun, deviceWords } from "@opensteer/client/computers";
import {
  iphoneScreenKeepAwakeTip,
  phonePlatform,
  phoneScreenAttachedMacs,
  phoneScreenStatus,
  screenControlAttached,
  type IntegrationAccess,
} from "@opensteer/client/integrations";
import type { MachineSummary } from "@opensteer/protocol";
import type { NativeSettingsTone } from "./native-settings-page.types.js";

/*
 * A phone's screen control, as its Device page shows it on both platforms. It is part of the
 * phone, never a device of its own: an iPhone's screen goes through a Mac, an Android phone's
 * through Opensteer Screen Control on the phone itself, and each is said in its own words.
 */

/**
 * Whether a Home's device is the phone this app is signed in as: the device its runner is, or
 * the phone its app joined beside screen control that came first.
 */
export function isThisPhone(
  machine: Pick<MachineSummary, "id" | "selfRunnerId">,
  runnerId: string,
): boolean {
  return machine.id === runnerId || machine.selfRunnerId === runnerId;
}

export interface ScreenControlView {
  /** Set up and attached, so its access and the ways to turn it off apply. */
  readonly on: boolean;
  readonly status: {
    readonly label: string;
    readonly detail: string | null;
    readonly tone: NativeSettingsTone;
  };
  readonly footer: string | null;
}

/**
 * The Screen control section of any phone's page, from the Home's projection. `access` is what
 * agents may do on its screen as the Home's apps read says; undefined until that is read.
 */
export function screenControlView(
  machine: MachineSummary,
  access: IntegrationAccess | null | undefined,
): ScreenControlView | null {
  if (!isPhoneMachine(machine)) return null;
  const platform = phonePlatform(machine);
  const ios = platform === "ios";
  const noun = phoneNoun(platform);
  const display = machine.phoneDisplay;
  if (display && screenControlAttached(machine))
    return {
      on: true,
      status: onStatus(machine, access, ios, noun),
      footer: ios
        ? iphoneScreenKeepAwakeTip
        : "Opensteer Screen Control, the helper app on this phone, is managed from Opensteer.",
    };
  // An iPhone whose every Mac was disconnected keeps its approvals for when it is set up again.
  const disconnected = display && ios ? phoneScreenStatus(machine) : null;
  return {
    on: false,
    status: disconnected
      ? { label: disconnected.label, detail: disconnected.fix, tone: "neutral" }
      : {
          label: "Not set up",
          detail: `Let agents see and tap this ${noun}’s screen. Set it up in Opensteer on ${
            ios ? "a Mac" : "a computer"
          } with this ${noun} plugged in.`,
          tone: "neutral",
        },
    footer:
      platform === "android"
        ? "Setting it up adds a helper app, Opensteer Screen Control, that Opensteer manages."
        : null,
  };
}

function onStatus(
  machine: MachineSummary,
  access: IntegrationAccess | null | undefined,
  ios: boolean,
  noun: string,
): ScreenControlView["status"] {
  const control = machine.phoneDisplay!.control;
  if (control.reason?.kind === "access-off")
    return {
      label: "Screen sharing is off",
      detail: `Agents are turned off for this ${noun}.`,
      tone: "neutral",
    };
  if (control.reason?.kind === "approval-required" || access === null)
    return {
      label: "Screen sharing is off",
      detail: "Agents can’t see or use its screen.",
      tone: "neutral",
    };
  if (control.state === "ready")
    return {
      label:
        access === "read"
          ? "Agents can see this screen"
          : access === "read-write"
            ? "Agents can see and control this screen"
            : deviceWords("devices.status.awake"),
      detail: ios
        ? `Through ${names(phoneScreenAttachedMacs(machine).map(({ runnerName }) => runnerName))}`
        : null,
      tone: "good",
    };
  // Anything else stopping it is said for its own platform: an Android phone names no Mac.
  const now = phoneScreenStatus(machine);
  return now
    ? { label: now.label, detail: now.fix, tone: tones[now.tone] }
    : { label: "Unavailable", detail: null, tone: "neutral" };
}

const tones = { online: "good", offline: "neutral", waiting: "attention" } as const;

function names(list: readonly string[]): string {
  if (list.length <= 1) return list[0] ?? "its Mac";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}
