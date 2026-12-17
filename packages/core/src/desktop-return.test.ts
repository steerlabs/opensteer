import { expect, it } from "vitest";
import { desktopReturn, openDesktopAppUrl } from "./desktop-return.js";
import { opensteerDesktopClient, opensteerMobileClient } from "./identity.js";

it("says how a sign-in ended for both addresses the desktop app answers", () => {
  for (const callback of [
    opensteerDesktopClient.accountCallback,
    opensteerDesktopClient.hostCallback,
  ]) {
    expect(desktopReturn(`${callback}?code=c&state=s`)).toMatchObject({
      signedIn: true,
      title: "You’re signed in",
    });
    expect(desktopReturn(`${callback}?error=access_denied&state=s`)).toMatchObject({
      signedIn: false,
      title: "Sign-in was declined",
    });
    expect(desktopReturn(`${callback}?error=server_error&state=s`)).toMatchObject({
      signedIn: false,
      title: "Sign-in didn’t finish",
    });
  }
});

it("leaves every other address to an ordinary redirect", () => {
  for (const location of [
    `${opensteerMobileClient.accountCallback}?code=c&state=s`,
    "https://app.opensteer.com/auth/callback?code=c",
    "https://example.test/?next=com.opensteer.opensteer:/oauth/account-callback",
    "/sign-in?client_id=opensteer-desktop",
    "",
  ])
    expect(desktopReturn(location)).toBeNull();
});

it("opens the app at an address that carries no sign-in", () => {
  expect(openDesktopAppUrl).toBe("com.opensteer.opensteer:/");
});
