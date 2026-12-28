import type { AuthorizationSessionOpener } from "./platform/authorization-browser.js";

/**
 * TRIAL ONLY, never merged. The switch trial signs its made-up person in itself, in place of the
 * system's sign-in sheet that nobody could tap: it gets the address and answers with the callback.
 */
export const trialBrowser: AuthorizationSessionOpener = {
  dismissAuthSession: () => undefined,
  async openAuthSessionAsync(url) {
    const response = await fetch(process.env.EXPO_PUBLIC_OPENSTEER_TRIAL_SIGN_IN!, {
      body: url,
      headers: { "content-type": "text/plain" },
      method: "POST",
    });
    return response.ok ? { type: "success", url: await response.text() } : { type: "cancel" };
  },
};
