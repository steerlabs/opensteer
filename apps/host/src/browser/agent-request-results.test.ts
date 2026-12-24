import { expect, it } from "vitest";
import {
  cardAgentResult,
  chromeCookiesAgentResult,
  savedLoginAgentResult,
} from "./agent-request-results.js";

const unavailable = { status: "unavailable", site: "https://example.com" } as const;

it.each([
  ["unconfirmed", "The sign-in may already have taken effect."],
  [
    "chrome-unreachable",
    "Chrome wasn't connected, so the person chose another way to sign in. They did not decline. saved_login_request can also sign in.",
  ],
  [
    "chrome-signed-out",
    "No cookies were copied. No paired Chrome profile is signed in to this site.",
  ],
  ["runtime-outdated", "No cookies were copied. This browser can't take a sign-in yet."],
] as const)("explains the Chrome sign-in outcome for %s", (reason, next) => {
  expect(chromeCookiesAgentResult({ ...unavailable, reason }, null)).toMatchObject({
    status: "blocked",
    cookiesStatus: "unavailable",
    reason,
    next,
    requestId: null,
  });
});

it("explains which credential was unavailable on the Mac running the browser", () => {
  expect(savedLoginAgentResult({ ...unavailable, reason: "no-saved-login" }, null)).toMatchObject({
    status: "blocked",
    loginStatus: "unavailable",
    reason: "no-saved-login",
    next: "No saved login was released. Passwords on the Mac running this browser has no saved login for this site.",
  });
  expect(cardAgentResult({ ...unavailable, reason: "no-saved-card" }, null)).toMatchObject({
    status: "blocked",
    cardStatus: "unavailable",
    reason: "no-saved-card",
    next: "No card was released. Passwords on the Mac running this browser has no saved card.",
  });
});
