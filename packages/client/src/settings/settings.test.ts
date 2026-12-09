import { describe, expect, it } from "vitest";
import { redirectSettingsPath, settingsRedirects } from "./index.js";

describe("Settings models", () => {
  it.each(settingsRedirects)("redirects %s with raw callback selectors", (from, to) => {
    const tail = "?integrationAttempt=a%2Bb&provider=google&workspace=w#computer-app-mail";
    expect(redirectSettingsPath(`${from}${tail}`)).toBe(`${to}${tail}`);
    expect(redirectSettingsPath(`${from}/child${tail}`)).toBe(
      `${to}${to === "/settings/plugins" || to === "/settings/account" ? "" : "/child"}${tail}`,
    );
    // A sibling with a longer name is not this page; it follows its parent's redirect, if any.
    const parent = settingsRedirects.find(
      ([other]) => other !== from && from.startsWith(`${other}/`),
    );
    const parentTo = parent?.[1];
    expect(redirectSettingsPath(`${from}-other`)).toBe(
      parent && parentTo
        ? parentTo === "/settings/plugins" || parentTo === "/settings/account"
          ? parentTo
          : `${parentTo}${from.slice(parent[0].length)}-other`
        : null,
    );
  });
});
