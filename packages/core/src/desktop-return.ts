import { opensteerDesktopApplicationId } from "./identity.js";

export const openDesktopAppLabel = "Open desktop app";

/** Brings the desktop app forward and nothing more, from a page with no sign-in to hand it. */
export const openDesktopAppUrl = `${opensteerDesktopApplicationId}:/`;

/** What the browser's tab says as a sign-in goes back to the desktop app. */
export interface DesktopReturn {
  readonly detail: string;
  readonly signedIn: boolean;
  readonly title: string;
}

/**
 * Whether `location` takes a browser back to the desktop app, and what its tab says then.
 *
 * A browser never shows an address only an app answers. Redirected to one, it hands it to the app
 * and leaves the tab on the page before: a provider's used-up "Choose an account", which looks
 * unfinished and only fails when it's used again. So whatever sends a browser to the desktop app
 * shows a page of its own that opens the app, and never redirects there. A phone's sign-in sheet
 * takes the redirect itself and closes, so a phone's own address is not one of these.
 */
export function desktopReturn(location: string): DesktopReturn | null {
  if (!location.startsWith(`${opensteerDesktopApplicationId}:`)) return null;
  const error = new URL(location).searchParams.get("error");
  if (error === null)
    return {
      detail: "Opening the Opensteer desktop app. If nothing happens, use the button below.",
      signedIn: true,
      title: "You’re signed in",
    };
  return {
    detail: "Try again from the Opensteer desktop app.",
    signedIn: false,
    title: error === "access_denied" ? "Sign-in was declined" : "Sign-in didn’t finish",
  };
}
