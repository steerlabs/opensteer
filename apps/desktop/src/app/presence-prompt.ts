import type { SystemPreferences } from "electron";

/** What this Mac's own prompt came to. */
export type MacPresenceAnswer = "confirmed" | "cancelled" | "unavailable";
/** Asks the person at this Mac to confirm one action, named in plain words. */
export type MacPresencePrompt = (reason: string) => Promise<MacPresenceAnswer>;

/**
 * Touch ID through Electron, in main, with the action in macOS's own sentence ("Opensteer is
 * trying to remove Tim's iMac."). A Mac without Touch ID cannot prompt here: it answers
 * `unavailable`, and the person signs in again instead (docs/known-limits.md). A failed or
 * cancelled Touch ID is `cancelled`: nothing happens, and nothing is shown as an error.
 */
export function macPresencePrompt(
  system: Pick<SystemPreferences, "canPromptTouchID" | "promptTouchID">,
): MacPresencePrompt {
  return async (reason) => {
    if (!system.canPromptTouchID()) return "unavailable";
    try {
      await system.promptTouchID(reason);
      return "confirmed";
    } catch {
      return "cancelled";
    }
  };
}
