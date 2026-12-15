import type { SystemPreferences } from "electron";

/** What this Mac's own Touch ID prompt came to. */
export type MacPresenceAnswer = "confirmed" | "cancelled" | "unavailable";
/** Asks the person at this Mac to confirm one action, named in plain words. */
export type MacPresencePrompt = (reason: string) => Promise<MacPresenceAnswer>;

type TouchId = Pick<SystemPreferences, "canPromptTouchID" | "promptTouchID">;

/**
 * Touch ID as this platform has it. Electron's Touch ID exists only on macOS: elsewhere
 * `canPromptTouchID` is not there to call, so another computer reads as a Mac without Touch ID,
 * and "Confirm it's you" signs in to the account again instead.
 */
export function platformTouchId(system: TouchId, platform: NodeJS.Platform): TouchId {
  if (platform === "darwin") return system;
  return {
    canPromptTouchID: () => false,
    promptTouchID: () => Promise.reject(new Error("Touch ID is only on macOS.")),
  };
}

/**
 * Touch ID through Electron, in main, with the action in macOS's own sentence ("Opensteer is
 * trying to remove Tim's iMac."). A failed or cancelled Touch ID is `cancelled`: nothing happens,
 * and nothing is shown as an error. A Mac without Touch ID cannot prompt here: `unavailable`.
 *
 * Electron's prompt is biometrics only (`LAPolicyDeviceOwnerAuthenticationWithBiometrics`): it
 * cannot fall back to the Mac's login password, and no native code that ships in every build runs
 * in this process to ask with `deviceOwnerAuthentication` instead (docs/known-limits.md). For the
 * Home's "Confirm it's you", `macHomePresencePrompt` gives such a Mac another way.
 */
export function macPresencePrompt(system: TouchId): MacPresencePrompt {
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

/** One action the Home needs the person present for, as the window asks it. */
export interface MacHomePresenceAsk {
  /** The action in plain words, after "Opensteer is trying to …". */
  readonly reason: string;
  readonly deploymentId: string;
  /** The window's own session, which a sign-in again must leave reading as present. */
  readonly sessionId: string;
  /** Whether this Mac's device key can sign for that session; Touch ID is useless without it. */
  readonly canSign: boolean;
}

/**
 * `confirmed` by Touch ID (main then signs with the device key); `signed-in-again` when the
 * person signed in to their Opensteer account again instead and the Home now reads the window's
 * session as signed in moments ago (nothing to sign); `cancelled`; `unavailable` when this Mac
 * has neither way.
 */
export type MacHomePresenceAnswer = MacPresenceAnswer | "signed-in-again";
export type MacHomePresencePrompt = (ask: MacHomePresenceAsk) => Promise<MacHomePresenceAnswer>;

/**
 * Signing in to the person's Opensteer account again on this Mac and having the Home mark the
 * window's session present: `signed-in` once both happened, `cancelled` if the person did not
 * finish signing in, `unavailable` when this Mac cannot (no account signed in here, or the Home
 * is not the one this Mac runs).
 */
export type MacSignInAgain = (
  ask: MacHomePresenceAsk,
) => Promise<"signed-in" | "cancelled" | "unavailable">;

/**
 * The Home's "Confirm it's you" on this Mac: Touch ID where it has it and its device key can
 * sign; otherwise (a Mac mini or Mac Studio, the likeliest main computer, or a window session no
 * device key signs for) a real, fresh sign-in to the person's Opensteer account, which the Home
 * then binds to the window's session for five minutes.
 */
export function macHomePresencePrompt(
  touchId: Pick<SystemPreferences, "canPromptTouchID">,
  prompt: MacPresencePrompt,
  signInAgain?: MacSignInAgain,
): MacHomePresencePrompt {
  return async (ask) => {
    if (ask.canSign && touchId.canPromptTouchID()) return prompt(ask.reason);
    if (!signInAgain) return "unavailable";
    const answer = await signInAgain(ask).catch(() => "unavailable" as const);
    return answer === "signed-in" ? "signed-in-again" : answer;
  };
}
