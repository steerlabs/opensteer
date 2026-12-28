import { describe, expect, it } from "vitest";
import { ThisHomeAddressSet, isThisHomeAddress, noHomeAddresses } from "./homeAddress.js";

const home = {
  origins: ["https://home.example.com", "https://route.opensteer.test:8443/ignored-path"],
  loopbackPorts: [4310],
};

describe("isThisHomeAddress", () => {
  const yes: string[] = [
    "https://home.example.com/",
    "https://HOME.example.com/tasks?x=1#frag",
    "wss://home.example.com/v1/realtime",
    "https://route.opensteer.test:8443/",
    "http://127.0.0.1:4310/",
    "http://localhost:4310/settings",
    "http://LOCALHOST:4310/",
    "http://app.localhost:4310/",
    "http://127.9.8.7:4310/",
    "http://[::1]:4310/",
    "http://[0:0:0:0:0:0:0:1]:4310/",
    "http://[::ffff:127.0.0.1]:4310/",
    "http://0x7f000001:4310/",
    "http://0.0.0.0:4310/",
    "http://localhost.:4310/",
    "view-source:http://127.0.0.1:4310/",
    "blob:https://home.example.com/0b7d1d38-1111-4222-8333-944455556666",
    "filesystem:http://localhost:4310/temporary/x",
    "\thttps://home.example.com/",
    "https://home%2eexample.com/",
    "https://home.example.com./",
    "https://home.example.com.:443/settings",
    "https://route.opensteer.test.:8443/",
    "http://[::ffff:0.0.0.0]:4310/",
    "http://sub.localhost.:4310/",
  ];
  for (const value of yes)
    it(`is the Home: ${JSON.stringify(value)}`, () => {
      expect(isThisHomeAddress(value, home)).toBe(true);
    });

  const no: unknown[] = [
    "http://localhost:5173/",
    "http://127.0.0.1:3000/",
    "http://[::1]:8080/",
    "https://home.example.com:444/",
    "http://home.example.com/",
    "https://route.opensteer.test/",
    "https://evil.example/https://home.example.com/",
    "https://evil.example/?u=http://localhost:4310",
    "http://192.168.1.10:4310/",
    "about:blank",
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html",
    "data:text/html,<a href=http://localhost:4310>",
    "not a url",
    42,
    undefined,
  ];
  for (const value of no)
    it(`is not the Home: ${JSON.stringify(value)}`, () => {
      expect(isThisHomeAddress(value, home)).toBe(false);
    });

  it("knows no address before the Home has told it", () => {
    expect(new ThisHomeAddressSet(noHomeAddresses).empty).toBe(true);
    expect(isThisHomeAddress("http://localhost:4310/", noHomeAddresses)).toBe(false);
  });

  it("treats a loopback Home on a default port as every loopback host on it", () => {
    const local = new ThisHomeAddressSet({ origins: [], loopbackPorts: [80] });
    expect(local.includes("http://localhost/")).toBe(true);
    expect(local.includesReported("http://127.0.0.1/")).toBe(true);
    expect(local.includes("http://localhost:8080/")).toBe(false);
  });

  it("answers a browser-reported address the same as a parsed one, scanning it first", () => {
    const set = new ThisHomeAddressSet(home);
    const reported = [
      "https://home.example.com/",
      "http://127.0.0.1:4310/",
      "http://[::1]:4310/",
      "http://[::ffff:7f00:1]:4310/",
      "view-source:http://localhost:4310/",
      "http://localhost:5173/",
      "https://web.test/",
    ];
    for (const value of reported)
      expect(set.includesReported(value), value).toBe(set.includes(value));
  });

  it("gives request patterns that match exactly what it refuses (D1)", () => {
    for (const loopbackPorts of [[4310], [80], [443]]) {
      const set = new ThisHomeAddressSet({ ...home, loopbackPorts });
      const patterns = set.requestPatterns().map((pattern) => new RegExp(pattern, "u"));
      const corpus = [
        ...yes,
        ...no.filter((value): value is string => typeof value === "string"),
        "http://localhost/",
        "https://localhost/",
        "http://127.0.0.1/x",
        "ws://localhost/socket",
        "wss://127.0.0.1/",
        "ws://127.0.0.1:4310/v1/realtime",
        "wss://home.example.com/v1/realtime",
        "ws://home.example.com/",
        "http://0.0.0.0:4310/",
        "http://[::]:4310/",
        "http://127.2.3.4:4310/",
        "http://localhost:43100/",
        "http://localhost:431/",
        "https://home.example.com.evil.test/",
        "https://evil.test/home.example.com/",
      ];
      for (const value of corpus) {
        let canonical: string;
        try {
          canonical = new URL(value.trim()).href;
        } catch {
          continue;
        }
        // A browser blocks requests to web sockets and pages, not to wrappers of them.
        if (!/^(?:https?|wss?):/u.test(canonical)) continue;
        expect(
          patterns.some((pattern) => pattern.test(canonical)),
          `${loopbackPorts[0]} ${canonical}`,
        ).toBe(set.includes(canonical));
      }
    }
  });

  it("keeps the data form for the wire", () => {
    expect(new ThisHomeAddressSet(home).toJSON()).toEqual({
      origins: ["https://home.example.com", "https://route.opensteer.test:8443"],
      loopbackPorts: [4310],
    });
  });
});

describe("a networked Home's apps, under its app host suffix", () => {
  const key = "abcdefghijklmnopqrstuvwxyz";
  const suffix = "cc-1234.home-trial.example.com";
  const cloud = { origins: [`https://${suffix}`], loopbackPorts: [4310], appHostSuffix: suffix };
  const set = new ThisHomeAddressSet(cloud);

  it("is never loaded as an ordinary page of a browser the Home owns, in any spelling", () => {
    for (const value of [
      `https://${key}.${suffix}/`,
      `https://${key.toUpperCase()}.${suffix}/x`,
      `https://${key}.${suffix}./`,
      `https://${key}.${suffix}:443/`,
      `https://${key}.${suffix}:8443/`,
      `http://${key}.${suffix}/`,
      `wss://${key}.${suffix}/socket`,
      `https://user:pass@${key}.${suffix}/`,
      `https://x.${key}.${suffix}/`,
      `https://anything.${suffix}/`,
      `view-source:https://${key}.${suffix}/`,
      `blob:https://${key}.${suffix}/0b7d1d38-1111-4222-8333-944455556666`,
      `https://${key}%2e${suffix}/`,
    ]) {
      expect(set.includes(value), value).toBe(true);
      expect(set.includesReported(new URL(value.trim()).href), value).toBe(true);
    }
    for (const value of [
      `https://${key}.cc-5678.home-trial.example.com/`,
      `https://${key}.${suffix}.evil.test/`,
      `https://evil.test/${key}.${suffix}`,
      `https://x${suffix}/`,
      // A server app's own loopback address, on its own port, stays as reachable as today.
      "http://127.0.0.1:3000/",
      "http://localhost:5173/",
    ])
      expect(set.includes(value), value).toBe(false);
  });

  it("keeps the Home's own origins exact: an app's name is in no session or framing list", () => {
    expect(set.origins).toEqual([`https://${suffix}`]);
    expect(set.toJSON()).toEqual({
      origins: [`https://${suffix}`],
      loopbackPorts: [4310],
      appHostSuffix: suffix,
    });
    expect(new ThisHomeAddressSet(set.toJSON()).includes(`https://${key}.${suffix}/`)).toBe(true);
    // A malformed suffix names nothing.
    const malformed = new ThisHomeAddressSet({ ...cloud, appHostSuffix: `.${suffix}` });
    expect(malformed.appHostSuffix).toBeUndefined();
    expect(malformed.includes(`https://${key}.${suffix}/`)).toBe(false);
  });

  it("gives request patterns that block exactly what it refuses", () => {
    const patterns = set.requestPatterns().map((pattern) => new RegExp(pattern, "u"));
    for (const value of [
      `https://${key}.${suffix}/`,
      `https://${key}.${suffix}:8443/x`,
      `wss://${key}.${suffix}/socket`,
      `http://${key}.${suffix}/`,
      `https://x.${key}.${suffix}/`,
      `https://${key}.${suffix}./`,
      `https://${suffix}/`,
      `https://${key}.cc-5678.home-trial.example.com/`,
      `https://${key}.${suffix}.evil.test/`,
      `https://x${suffix}/`,
      `https://evil.test/?u=https://${key}.${suffix}/`,
    ]) {
      const canonical = new URL(value).href;
      expect(
        patterns.some((pattern) => pattern.test(canonical)),
        canonical,
      ).toBe(set.includes(canonical));
    }
  });
});

it("names the app gateway's cookie among the Home's own, so no import carries it", async () => {
  const { isHomeSessionCookieName } = await import("./homeAddress.js");
  for (const name of ["__Host-opensteer-app", "opensteer-app"])
    expect(isHomeSessionCookieName(name), name).toBe(true);
  for (const name of ["__Host-opensteer-apple", "opensteer-app2", "__Host-login"])
    expect(isHomeSessionCookieName(name), name).toBe(false);
});

it("knows where the person acts as themselves, and which cookies are their sign-in there", async () => {
  const { ThisHomeAddressSet, homeAddressesOnWire } = await import("./homeAddress.js");
  const addresses = {
    origins: ["https://home.example.com", "http://localhost:4310"],
    loopbackPorts: [4310],
    appHostSuffix: "home.apps.example.net",
    accountOrigins: ["https://accounts.example.com", "https://portal.example.com"],
  };
  const set = new ThisHomeAddressSet(addresses);
  expect(new ThisHomeAddressSet(set.toJSON()).toJSON()).toEqual(addresses);
  expect(homeAddressesOnWire(set)).toEqual(addresses);
  for (const url of [
    "https://accounts.example.com/sign-in",
    "https://accounts.example.com./consent",
    "view-source:https://accounts.example.com/",
    "blob:https://accounts.example.com/one",
    "wss://accounts.example.com/",
    "https://portal.example.com/account",
    // A browser sends every port and scheme of a host the same cookies.
    "https://accounts.example.com:8443/",
    "http://accounts.example.com/",
    "blob:https://portal.example.com:8443/one",
    "https://home.example.com:8443/",
  ]) {
    expect(set.isPersons(url), url).toBe(true);
    // The person uses it in any browser: only the Home's own pages load in none.
    expect(set.includesReported(url), url).toBe(false);
  }
  for (const url of ["https://home.example.com/", "http://127.0.0.1:4310/tasks"])
    expect([set.isPersons(url), set.includesReported(url)], url).toEqual([true, true]);
  for (const url of [
    "https://example.com/docs",
    "https://my-accounts.example.com/",
    "https://accounts.example.com.evil.test/",
    "http://localhost:5173/",
    "https://web.test/?next=https://accounts.example.com/",
    "about:blank",
    undefined,
  ])
    expect(set.isPersons(url), String(url)).toBe(false);
  for (const domain of [
    "accounts.example.com",
    "portal.example.com",
    ".Home.Example.com",
    "one.home.apps.example.net",
  ])
    expect(set.hasPersonsCookies(domain), domain).toBe(true);
  // A local cookie is every local server's: a copy somebody builds and tests goes on as it was.
  for (const domain of ["example.com", ".example.com", "localhost", "127.0.0.1", "web.test"])
    expect(set.hasPersonsCookies(domain), domain).toBe(false);
  // Set for a domain above them, a cookie is sent to them too.
  for (const domain of ["accounts.example.com", ".example.com", "example.com", "apps.example.net"])
    expect(set.reachesPersonsCookies(domain), domain).toBe(true);
  for (const domain of ["", "my.example.com", "web.test", ".localhost"])
    expect(set.reachesPersonsCookies(domain), domain).toBe(false);
});

it("has one wire form, which keeps the app host suffix and says nothing for a Home that has none", async () => {
  const { homeAddressesOnWire } = await import("./homeAddress.js");
  expect(homeAddressesOnWire({ origins: [], loopbackPorts: [] })).toBeUndefined();
  expect(
    homeAddressesOnWire({ origins: [], loopbackPorts: [], appHostSuffix: "home.apps.example.net" }),
  ).toEqual({ origins: [], loopbackPorts: [], appHostSuffix: "home.apps.example.net" });
  expect(
    homeAddressesOnWire({ origins: ["https://home.example.com"], loopbackPorts: [4310] }),
  ).toEqual({
    origins: ["https://home.example.com"],
    loopbackPorts: [4310],
  });
});

describe("one matcher for every spelling a browser reports (M3)", () => {
  /** CDP `Fetch.enable` urlPattern matching: `*` is any run, `?` one character. */
  const matches = (pattern: string, url: string) =>
    new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
        .replace(/\*/gu, ".*")
        .replace(/\?/gu, ".")}$`,
      "u",
    ).test(url);
  const cases = [
    {
      home: { origins: ["https://home.example.com"], loopbackPorts: [80] },
      urls: [
        "https://home.example.com/",
        "https://home.example.com./settings",
        "wss://home.example.com/v1/realtime",
        "https://user@home.example.com/",
        "http://localhost/",
        "http://127.0.0.1./tasks",
        "http://[::1]/",
        "http://sub.localhost/",
      ],
    },
    {
      home: { origins: ["http://127.0.0.1:4310"], loopbackPorts: [4310] },
      urls: ["http://localhost.:4310/", "http://127.0.0.2:4310/x", "ws://[::1]:4310/socket"],
    },
  ];
  for (const { home, urls } of cases)
    for (const url of urls)
      it(`pauses and refuses ${url}`, () => {
        const set = new ThisHomeAddressSet(home);
        const patterns = set.reportedNeedles.map((needle) => `*${needle}*`);
        expect(patterns.some((pattern) => matches(pattern, url))).toBe(true);
        expect(set.includesReported(url)).toBe(true);
      });
});
