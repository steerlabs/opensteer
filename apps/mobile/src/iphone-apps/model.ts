import { deviceWords } from "@opensteer/client/computers";
import { presentClientIssue } from "@opensteer/client/feedback";
import type { IphoneAppsSnapshot } from "../platform/iphone-apps-types.js";
import type { IphoneAddFailure, IphoneAppsNotice } from "./controller.js";

/** This phone as a device of an Opensteer, in the words the person reads. */

/** `{Opensteer}`: the Deployment by its row's name, as Opensteer Screen Control says it. */
export function opensteerOn(deploymentName: string): string {
  return `Opensteer on ${deploymentName}`;
}

export function addIphoneFailureText(
  failure: IphoneAddFailure,
  opensteer: string,
  noun = "iPhone",
): string {
  switch (failure.kind) {
    case "remote-access-off":
    case "host-unreachable":
      return `Can’t reach ${opensteer}. Open Opensteer on it, then try again.`;
    case "host-mismatch":
      return `That address now belongs to a different Opensteer, so this ${noun} didn't connect. Try again later.`;
    case "too-long":
      return `Adding this ${noun} took too long. Try again.`;
    case "needs-update":
      return `Update Opensteer on this ${noun}, then try again.`;
    case "profile-mismatch":
      return `This ${noun} couldn't be added. Remove it from Devices on another device, then add it again.`;
    case "enrolled-elsewhere":
      return `This ${noun} is already added to another Opensteer. Remove it there first.`;
    case "host-refused":
      return presentClientIssue({
        code: "rejected",
        action: `add this ${noun}`,
        done: "added",
        reason: failure.reason,
        ...(failure.said ? { said: failure.said } : {}),
      }).title;
    case "webview-outdated":
      return "Update Android System WebView and Chrome in the Play Store, then try again.";
    case "failed":
      return `This ${noun} wasn't added. Try again.`;
  }
}

export type IphoneTone = "amber" | "green" | "muted";

export interface IphoneStatusLine {
  readonly text: string;
  readonly tone: IphoneTone;
}

/** Nothing but a newer app on this phone gets it further. */
export function phoneNeedsUpdate({ issue }: Pick<IphoneAppsSnapshot, "issue">): boolean {
  return issue === "needs-update";
}

/**
 * Whether this phone is connected, on its own page and in the list of devices. Never Online while
 * the app itself cannot reach that Opensteer (`live`), which the phone may hear of a moment later.
 */
export function iphoneStatusLine(
  snapshot: IphoneAppsSnapshot,
  opensteer: string,
  noun = "iPhone",
  live = true,
): IphoneStatusLine {
  // Asleep, off or only closed there: this phone can't tell, so it says no more than it knows.
  const away = { text: `Can’t reach ${opensteer}`, tone: "amber" } as const;
  switch (snapshot.issue) {
    case "remote-access-off":
    case "host-unreachable":
      return away;
    case "needs-update":
      return { text: `Update Opensteer on this ${noun}`, tone: "amber" };
    case "protocol-error":
      return { text: `Update Opensteer here and on ${opensteer}, then reopen it`, tone: "amber" };
    case "host-mismatch":
      return {
        text: `That address now belongs to a different Opensteer, so this ${noun} didn't connect.`,
        tone: "amber",
      };
    case "profile-mismatch":
      return {
        text: `This ${noun} couldn't be added. Remove it from Devices on another device, then add it again.`,
        tone: "amber",
      };
    case "sign-in-required":
      return { text: `Sign in again to keep using this ${noun} with Opensteer.`, tone: "amber" };
    case "enrollment-expired":
    case "enrollment-refused":
    case "failed":
    case "removed":
    case null:
      break;
  }
  if (snapshot.issueMessage !== null) return { text: snapshot.issueMessage, tone: "amber" };
  switch (snapshot.connection) {
    case "online":
      return live ? { text: deviceWords("devices.status.awake"), tone: "green" } : away;
    case "connecting":
      return { text: `Connecting to ${opensteer}…`, tone: "amber" };
    case "retrying":
      return away;
    case "background":
    case "none":
    case "stopped":
      return { text: `Not connected to ${opensteer}`, tone: "muted" };
  }
}

/** This phone signed out, but `computer` hasn't heard: its signed leave waits here to be sent. */
export function iphoneNotTold(
  notice: Pick<IphoneAppsNotice, "name">,
  computer: string,
): {
  readonly detail: string;
  readonly title: string;
} {
  return {
    detail: `${notice.name} stopped sharing. Open this app again when ${computer} is online to finish signing out.`,
    title: `Sign-out waiting for ${computer}`,
  };
}
