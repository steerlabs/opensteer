import type { Request } from "@opensteer/core";
import type { SavedLoginResult, UseCardResult, ChromeCookiesResult } from "@opensteer/protocol";
import { requestPendingGuidance } from "@opensteer/shared/requestGuidance";
import { immediateRequestResult, requestResult } from "../mcp/request-result.js";

export function savedLoginAgentResult(result: SavedLoginResult, request: Request | null) {
  const next =
    request?.status === "pending"
      ? requestPendingGuidance
      : result.status === "ready"
        ? "Login reference ready. The fields still need filling and the account needs verification after sign-in."
        : result.status === "unavailable" && result.reason === "no-passwords-in-this-browser"
          ? noPasswordsHere("login")
          : withReason("No saved login was released.", result);
  return {
    ...(request
      ? requestResult(request, next, "replayed" in result && result.replayed === true)
      : immediateRequestResult(
          "browser.password-sign-in",
          result.status === "ready" ? "fulfilled" : "blocked",
          next,
        )),
    site: result.site,
    loginStatus: result.status,
    ...(result.status === "ready" ? { loginRef: result.loginRef, account: result.account } : {}),
    ...(result.status === "unavailable" ? { reason: result.reason } : {}),
  };
}

export function cardAgentResult(result: UseCardResult, request: Request | null) {
  const next =
    request?.status === "pending"
      ? requestPendingGuidance
      : result.status === "ready"
        ? "Card reference ready for filling only. A purchase needs separate authorization from the person."
        : result.status === "needs-approval"
          ? "No card was released. The person’s approval is required."
          : result.status === "unavailable" && result.reason === "no-passwords-in-this-browser"
            ? noPasswordsHere("card")
            : withReason("No card was released.", result);
  return {
    ...(request
      ? requestResult(request, next)
      : immediateRequestResult(
          "browser.password-sign-in",
          result.status === "ready" ? "fulfilled" : "blocked",
          next,
        )),
    site: result.site,
    cardStatus: result.status,
    ...(result.status === "ready"
      ? { cardRef: result.cardRef, brand: result.brand, lastFour: result.lastFour }
      : {}),
    ...(result.status === "unavailable" ? { reason: result.reason } : {}),
  };
}

/** What a Passwords reason means on the Mac running this browser, where the name says less. */
const passwordsReasons: Readonly<Record<string, string>> = {
  "no-saved-login": "Passwords on the Mac running this browser has no saved login for this site.",
  "no-saved-card": "Passwords on the Mac running this browser has no saved card.",
  "passwords-off": "The person turned off agent use of Passwords on the Mac running this browser.",
  "passwords-not-set-up": "Passwords isn't set up yet on the Mac running this browser.",
  "passwords-not-responding": "Passwords on the Mac running this browser isn't responding.",
};

function withReason(sentence: string, result: { status: string; reason?: string }): string {
  const meaning =
    result.status === "unavailable" && result.reason && passwordsReasons[result.reason];
  return meaning ? `${sentence} ${meaning}` : sentence;
}

/** Names no other computer: which ones the agent may use is its grant's to say. */
function noPasswordsHere(credential: "login" | "card"): string {
  return `No saved ${credential} was released: saved passwords and cards belong to each Mac, and this browser is not on a Mac that has them.`;
}

export function chromeCookiesAgentResult(result: ChromeCookiesResult, request: Request | null) {
  const next =
    request?.status === "pending"
      ? requestPendingGuidance
      : result.status === "copied"
        ? "Cookies were copied. They take effect when the page reloads."
        : result.status === "unavailable" && result.reason === "unconfirmed"
          ? "The sign-in may already have taken effect."
          : result.status === "unavailable" && result.reason === "chrome-unreachable"
            ? "Chrome wasn't connected, so the person chose another way to sign in. They did not decline. saved_login_request can also sign in."
            : result.status === "unavailable" && result.reason === "chrome-signed-out"
              ? "No cookies were copied. No paired Chrome profile is signed in to this site."
              : result.status === "unavailable" && result.reason === "runtime-outdated"
                ? "No cookies were copied. This browser can't take a sign-in yet."
                : "No cookies were copied.";
  return {
    ...(request
      ? requestResult(request, next, "replayed" in result && result.replayed === true)
      : immediateRequestResult(
          "browser.sign-in",
          result.status === "copied" ? "fulfilled" : "blocked",
          next,
        )),
    site: result.site,
    cookiesStatus: result.status,
    ...(result.status === "copied"
      ? { sourceName: result.sourceName, profileName: result.profileName }
      : {}),
    ...(result.status === "unavailable" ? { reason: result.reason } : {}),
  };
}
