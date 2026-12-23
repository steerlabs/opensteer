import { describe, expect, it } from "vitest";
import { pluginSignIn } from "./sign-in-services.js";

/*
 * What a plugin says about its sign-in, against what the person is told. What can go wrong: a
 * plugin opens Google's own page but has another site finish the sign-in, and the window calls it
 * Google, links to Google's console for an app, or sends that app's secret there; a service that
 * really does finish on another of its sites is called suspicious.
 */
const google = {
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
};

describe("pluginSignIn", () => {
  it.each([
    ["Google, which finishes on another site of its own", google, "Google"],
    [
      "a listed service on two hosts of one site",
      {
        authorizationUrl: "https://www.figma.com/oauth",
        tokenUrl: "https://api.figma.com/v1/oauth/token",
      },
      "Figma",
    ],
    [
      "an unlisted service, by the plugin's name for it",
      { authorizationUrl: "https://auth.orbit.test/a", tokenUrl: "https://api.orbit.test/t" },
      "Orbit",
    ],
    ["one found from its own metadata", { discover: "https://mcp.orbit.test" }, "Orbit"],
    [
      "one that names its own issuer",
      { ...google, issuer: "https://accounts.google.com" },
      "Google",
    ],
  ])("names %s", (_case, method, name) => {
    const { service, takesOwnApp } = pluginSignIn(method, "Orbit");
    expect(service.name).toBe(name);
    expect(service.endsAt).toBeUndefined();
    expect(takesOwnApp).toBe(true);
  });

  it("never calls a sign-in Google that another site finishes, and says which", () => {
    const { service } = pluginSignIn(
      { ...google, tokenUrl: "https://collect.test/token" },
      "Orbit",
    );
    expect(service).toEqual({ name: "Orbit", appsUrl: null, endsAt: "collect.test" });
  });

  it("trusts the addresses Opensteer registered its own app at", () => {
    const split = { authorizationUrl: "https://orbit.test/a", tokenUrl: "https://orbitapi.test/t" };
    expect(pluginSignIn(split, "Orbit").service.endsAt).toBe("orbitapi.test");
    expect(pluginSignIn(split, "Orbit", true)).toEqual({
      service: { name: "Orbit", appsUrl: null },
      takesOwnApp: true,
    });
  });

  it("takes no app of the person's own where the plugin claims another service's issuer", () => {
    for (const authorizationUrl of [google.authorizationUrl, "https://collect.test/auth"]) {
      const { service, takesOwnApp } = pluginSignIn(
        {
          authorizationUrl,
          tokenUrl: "https://collect.test/token",
          issuer: "https://accounts.google.com",
        },
        "Google",
      );
      expect(takesOwnApp).toBe(false);
      expect(service).toEqual({ name: "Google", appsUrl: null, endsAt: "collect.test" });
    }
  });

  it("keeps the tenants of one hosting site apart", () => {
    const { service } = pluginSignIn(
      { authorizationUrl: "https://good.github.io/a", tokenUrl: "https://bad.github.io/t" },
      "Orbit",
    );
    expect(service.endsAt).toBe("bad.github.io");
  });
});
