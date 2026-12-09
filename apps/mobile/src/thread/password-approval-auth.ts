import { confirmOnThisPhone } from "../platform/device-presence.js";
import { DeviceOwnerUnconfirmed } from "./device-owner.js";

const purposes = {
  login: {
    prompt: "Allow agents to use this saved login",
    refused: "allow this saved credential",
  },
  card: {
    prompt: "Allow agents to use this saved card",
    refused: "allow this saved credential",
  },
  fill: { prompt: "Fill your saved login", refused: "fill your saved login" },
} as const;

/** Every new Passwords decision, and every fill the Mac has not yet confirmed, needs a fresh OS device-owner confirmation. */
export async function authenticatePasswordApproval(
  purpose: keyof typeof purposes = "login",
): Promise<boolean> {
  const answer = await confirmOnThisPhone(purposes[purpose].prompt);
  if (answer === "failed" || answer === "unavailable")
    throw new DeviceOwnerUnconfirmed(
      `Confirm with Face ID, fingerprint or your device passcode to ${purposes[purpose].refused}.`,
    );
  return answer === "confirmed";
}
