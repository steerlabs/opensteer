import { describe, expect, it, vi } from "vitest";
import { HomeAddressBook, thisHomeAddresses } from "./home-addresses.js";
import { signInSiteRefusal } from "./sign-in-admission.js";

describe("HomeAddressBook", () => {
  it("is the canonical origin, the current route and loopback on this Home's own ports", async () => {
    let route: string | null = null;
    const readRoute = vi.fn(async () => route);
    const book = new HomeAddressBook({
      canonicalOrigin: new URL("http://127.0.0.1:4310"),
      listenPort: 4310,
      readRoute,
      personalRemoteAccess: true,
    });
    expect(book.current().toJSON()).toEqual({
      origins: ["http://127.0.0.1:4310"],
      loopbackPorts: [4310],
    });
    route = "https://route.opensteer.test";
    // Reading the set reads nothing: the route is the one the last refresh read.
    expect(book.current().includes("https://route.opensteer.test/")).toBe(false);
    expect(readRoute).not.toHaveBeenCalled();
    await book.refresh();
    expect(book.current().includes("https://route.opensteer.test/")).toBe(true);
    expect(book.current().includes("http://localhost:4310/")).toBe(true);
    expect(book.current().includes("http://localhost:5173/")).toBe(false);
    route = null;
    await book.refresh();
    expect(book.current().includes("https://route.opensteer.test/")).toBe(false);
  });

  it("publishes a committed route without reading, and says whether the set changed (B1, B2)", () => {
    const readRoute = vi.fn(async () => null);
    const book = new HomeAddressBook({
      canonicalOrigin: new URL("http://127.0.0.1:4310"),
      listenPort: 4310,
      readRoute,
      personalRemoteAccess: true,
    });
    expect(book.linkOrigin()).toBe("http://127.0.0.1:4310");
    expect(book.publish("https://route.opensteer.test")).toBe(true);
    expect(book.current().includes("https://route.opensteer.test/x")).toBe(true);
    // Links name Opensteer's stable address, which a move to another computer keeps.
    expect(book.linkOrigin()).toBe("https://route.opensteer.test");
    expect(book.connectionOrigin()).toBe("http://127.0.0.1:4310");
    expect(book.publish("https://route.opensteer.test")).toBe(false);
    expect(book.publish(null)).toBe(true);
    expect(book.linkOrigin()).toBe("http://127.0.0.1:4310");
    expect(book.current().includes("https://route.opensteer.test/x")).toBe(false);
    expect(readRoute).not.toHaveBeenCalled();
  });

  it("uses only the current Mac client routes for browser addresses", () => {
    const book = new HomeAddressBook({
      canonicalOrigin: new URL("http://127.0.0.1:4310"),
      personalRemoteAccess: true,
      listenPort: 4310,
      readRoute: async () => null,
      accountOrigins: [new URL("https://account.test")],
    });
    const remote = "https://remote.connect.test";
    book.publish(remote);
    for (const local of ["http://localhost:4310", "http://[::1]:4310", "http://127.0.0.1:4310"])
      expect(book.browserConnectionOrigin(local)).toBe(local);
    for (const unknown of [
      undefined,
      "https://forged.test",
      "http://127.0.0.1:8000",
      "http://app.localhost:4310",
      "https://account.test",
      "https://remote.connect.test@forged.test",
    ])
      expect(book.browserConnectionOrigin(unknown)).toBe(remote);
    book.publish("https://next.connect.test");
    expect(book.browserConnectionOrigin(remote)).toBe("https://next.connect.test");
    book.publish(null);
    expect(book.browserConnectionOrigin(remote)).toBe("http://127.0.0.1:4310");
  });

  it("only gives out a Cloud Computer's current Connect route, even after a change", () => {
    const book = new HomeAddressBook({
      canonicalOrigin: new URL("https://private.home.test"),
      personalRemoteAccess: true,
      listenPort: 4310,
      readRoute: async () => null,
    });
    expect(() => book.connectionOrigin()).toThrow(/Connect/);
    expect(() => book.browserConnectionOrigin("https://private.home.test")).toThrow(/Connect/);
    // A link is written where a task's end is recorded, so it always has an address.
    expect(book.questionOrigin()).toBeNull();
    expect(book.linkOrigin()).toBe("https://private.home.test");
    book.publish("https://first.connect.test");
    expect(book.linkOrigin()).toBe("https://first.connect.test");
    expect(book.questionOrigin()).toBe(book.linkOrigin());
    expect(book.connectionOrigin()).toBe("https://first.connect.test");
    expect(book.browserConnectionOrigin("https://private.home.test")).toBe(
      "https://first.connect.test",
    );
    book.publish("https://second.connect.test");
    expect(book.connectionOrigin()).toBe("https://second.connect.test");
    book.publish(null);
    expect(() => book.connectionOrigin()).toThrow(/Connect/);
    expect(book.linkOrigin()).toBe("https://private.home.test");
  });

  it("counts the listen port and a loopback canonical origin's own port", () => {
    const book = new HomeAddressBook({
      canonicalOrigin: new URL("http://localhost:8080"),
      personalRemoteAccess: true,
      listenPort: 4310,
      readRoute: async () => null,
    });
    expect([...book.current().loopbackPorts].sort()).toEqual([4310, 8080]);
    const hosted = new HomeAddressBook({
      canonicalOrigin: new URL("https://home.example.com"),
      personalRemoteAccess: false,
      listenPort: 4310,
      readRoute: async () => null,
    });
    expect(hosted.connectionOrigin()).toBe("https://home.example.com");
    expect(hosted.current().toJSON()).toEqual({
      origins: ["https://home.example.com"],
      loopbackPorts: [4310],
    });
  });

  it("gives sign-in admission the same origins it refuses, and every loopback site besides", async () => {
    const refuses = signInSiteRefusal({
      canonicalOrigin: "https://home.example.com",
      currentRoute: async () => null,
      // Sites are registrable domains: the Home's site is example.com.
    });
    expect(await refuses("https://example.com")).toBe(true);
    expect(await refuses("http://localhost")).toBe(true);
    expect(await refuses("https://web.test")).toBe(false);
    expect(
      thisHomeAddresses({
        canonicalOrigin: "https://home.example.com",
        routeOrigin: "https://route.test",
        loopbackPorts: [],
      }).origins,
    ).toEqual(["https://home.example.com", "https://route.test"]);
  });

  it("copies no sign-in to the Account the Home belongs to, and every other site's", async () => {
    const refuses = signInSiteRefusal({
      canonicalOrigin: "http://localhost:4310",
      currentRoute: async () => null,
      accountOrigins: ["https://accounts.example.com", "https://portal.example.net"],
    });
    expect(await refuses("https://example.com")).toBe(true);
    expect(await refuses("https://example.net")).toBe(true);
    expect(await refuses("https://web.test")).toBe(false);
  });

  it("refuses a sign-in to any site that holds a networked Home's apps, as it refuses the Home's own", async () => {
    const { browserSiteFromUrl } = await import("@opensteer/browser-profile/source-state");
    const refuses = signInSiteRefusal({
      canonicalOrigin: "https://home.example.com",
      currentRoute: async () => null,
      appHostSuffix: "cc-1234.apps.example.net",
    });
    // An app's address, as `chrome_cookies_request` or `saved_login_request` names it: its site is
    // the apps domain's, which holds every app's `__Host-opensteer-app` cookie.
    const app = `https://${"a".repeat(26)}.cc-1234.apps.example.net`;
    expect(await refuses(browserSiteFromUrl(app))).toBe(true);
    expect(await refuses("https://example.net")).toBe(true);
    expect(await refuses("https://example.com")).toBe(true);
    expect(await refuses("https://web.test")).toBe(false);
    expect(await refuses("https://example.org")).toBe(false);
    // A Mac Home's apps, at `<appkey>.localhost`, are on loopback, refused as before.
    expect(await refuses(browserSiteFromUrl(`http://${"a".repeat(26)}.localhost:4310`))).toBe(true);
  });
});
