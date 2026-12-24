import { isPhoneMachine, phoneNoun } from "@opensteer/client/computers";
import {
  iphoneScreenKeepAwakeTip,
  phonePlatform,
  phoneScreenAttachedMacs,
  phoneScreenStatus,
  screenControlAttached,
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
  /** Set up and attached, so the ways to turn it off apply. */
  readonly on: boolean;
  readonly status: {
    readonly label: string;
    readonly detail: string | null;
    readonly tone: NativeSettingsTone;
  };
  readonly footer: string | null;
}

/**
 * The Screen control section of any phone's page: how it is set up and whether it can be used now.
 * What agents may do with the screen is chosen above it, with the rest the phone has.
 */
export function screenControlView(machine: MachineSummary): ScreenControlView | null {
  if (!isPhoneMachine(machine)) return null;
  const platform = phonePlatform(machine);
  const ios = platform === "ios";
  const noun = phoneNoun(platform);
  const display = machine.phoneDisplay;
  if (display && screenControlAttached(machine)) {
    const now = phoneScreenStatus(machine);
    const through = ios
      ? `Through ${names(phoneScreenAttachedMacs(machine).map(({ runnerName }) => runnerName))}`
      : null;
    return {
      on: true,
      status: now
        ? {
            label: now.label,
            detail: now.fix ?? (now.tone === "online" ? through : null),
            tone: tones[now.tone],
          }
        : { label: "Unavailable", detail: null, tone: "neutral" },
      footer: ios
        ? iphoneScreenKeepAwakeTip
        : "Opensteer Screen Control, the helper app on this phone, is managed from Opensteer.",
    };
  }
  // An iPhone whose every Mac was disconnected keeps its choices for when it is set up again.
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

const tones = { online: "good", offline: "neutral", waiting: "attention" } as const;

function names(list: readonly string[]): string {
  if (list.length <= 1) return list[0] ?? "its Mac";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}
