import * as LocalAuthentication from "expo-local-authentication";
import type { PresenceProver } from "@opensteer/client/host";
import type { IphoneAppsBridge } from "./iphone-apps-types.js";

/** What this phone's own prompt (Face ID, fingerprint, the device passcode) came to. */
export type DevicePromptAnswer = "confirmed" | "cancelled" | "failed" | "unavailable";
export type DevicePrompt = (promptMessage: string) => Promise<DevicePromptAnswer>;

const cancelled = new Set(["user_cancel", "app_cancel", "system_cancel"]);
const cannotAsk = new Set(["not_enrolled", "not_available", "passcode_not_set"]);

/**
 * The phone's one owner prompt: saved-password decisions and actions that need the person
 * present both ask here.
 */
export const confirmOnThisPhone: DevicePrompt = async (promptMessage) => {
  const result = await LocalAuthentication.authenticateAsync({
    promptMessage,
    cancelLabel: "Cancel",
    disableDeviceFallback: false,
  });
  if (result.success) return "confirmed";
  if (cancelled.has(result.error)) return "cancelled";
  return cannotAsk.has(result.error) ? "unavailable" : "failed";
};

/**
 * How this phone proves the person present: its own prompt, then its device key signs exactly
 * the command the Home asked about, for this session. The session is bound to this phone the
 * way the app always binds it once the phone is a device (iphone-apps/controller.ts); a phone
 * that is no device of this Opensteer, or a build without the signer, cannot prove it, and the
 * person signs in again instead.
 */
export function phonePresenceProver(input: {
  readonly deploymentId: string;
  readonly bridge: Pick<IphoneAppsBridge, "signPresence" | "getSnapshot">;
  readonly prompt?: DevicePrompt;
}): PresenceProver {
  const prompt = input.prompt ?? confirmOnThisPhone;
  return async (ask) => {
    const sign = input.bridge.signPresence;
    const { deploymentId } = input;
    const enrollment = input.bridge.getSnapshot().enrollment;
    if (
      !sign ||
      enrollment?.deploymentId !== deploymentId ||
      enrollment.state !== "enrolled"
    )
      return "unavailable";
    const answer = await prompt(`Confirm it’s you to ${ask.reason}`);
    if (answer === "cancelled") return "cancelled";
    if (answer !== "confirmed") return "unavailable";
    try {
      return await sign.call(input.bridge, {
        deploymentId,
        sessionId: ask.sessionId,
        command: ask.command,
        inputDigest: ask.inputDigest,
      });
    } catch {
      return "unavailable";
    }
  };
}
