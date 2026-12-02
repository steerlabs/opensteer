import { expect, it } from "vitest";
import {
  AcceptChStore,
  browserIdentity,
  clientHintHeaderMap,
  greaseBrand,
  reducedUserAgentMetadata,
} from "./identity.js";

it("computes the GREASE brand the way Chromium seeds it from the major", () => {
  // 152 and 156 are measured from shipped Electron engines' own userAgentData; the rest
  // pin the algorithm so an engine bump cannot silently change the brand.
  expect(greaseBrand(152)).toEqual({ brand: "Not?A_Brand", version: "24" });
  expect(greaseBrand(151)).toEqual({ brand: "Not=A?Brand", version: "99" });
  expect(greaseBrand(153)).toEqual({ brand: "Not_A Brand", version: "8" });
  expect(greaseBrand(156)).toEqual({ brand: "Not:A-Brand", version: "8" });
});

it("answers Accept-CH high-entropy hints from the same JS metadata and respects clearing", () => {
  const identity = browserIdentity(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36",
    { architecture: "arm", bitness: "64", platformVersion: "27.0.1" },
  );
  const hints = clientHintHeaderMap(identity.userAgentMetadata!);
  const store = new AcceptChStore(2);
  store.observeResponseHeaders("https://accounts.google.com", {
    "Accept-CH": [
      "Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors",
    ],
  });
  expect(
    store.applyRequestHeaders("https://accounts.google.com", { "User-Agent": "x" }, hints),
  ).toEqual({
    "User-Agent": "x",
    "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"',
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"macOS"',
    "Sec-CH-UA-Arch": '"arm"',
    "Sec-CH-UA-Bitness": '"64"',
    "Sec-CH-UA-Full-Version": '"156.0.8078.109"',
    "Sec-CH-UA-Full-Version-List": '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.109"',
    "Sec-CH-UA-Model": '""',
    "Sec-CH-UA-Platform-Version": '"27.0.1"',
    "Sec-CH-UA-WoW64": "?0",
    "Sec-CH-UA-Form-Factors": '"Desktop"',
  });
  // Subresource requests that already have Sec-CH-UA still receive requested high-entropy hints.
  expect(
    store.applyRequestHeaders(
      "https://accounts.google.com",
      { "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"' },
      hints,
    ),
  ).toMatchObject({
    "Sec-CH-UA-Arch": '"arm"',
    "Sec-CH-UA-Platform-Version": '"27.0.1"',
  });
  // Empty Accept-CH clears cached hints per RFC 8942.
  store.observeResponseHeaders("https://accounts.google.com", { "accept-ch": [""] });
  expect(
    store.applyRequestHeaders(
      "https://accounts.google.com",
      { "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"' },
      hints,
    ),
  ).toBeNull();
  // Clear-Site-Data clears cached hints, and LRU bounds memory.
  store.observeResponseHeaders("https://a.test", { "Accept-CH": ["Sec-CH-UA-Arch"] });
  store.observeResponseHeaders("https://b.test", { "Accept-CH": ["Sec-CH-UA-Bitness"] });
  store.observeResponseHeaders("https://c.test", { "Accept-CH": ["Sec-CH-UA-Model"] });
  expect(store.requested("https://a.test")).toBeUndefined();
  store.observeResponseHeaders("https://b.test", { "Clear-Site-Data": ['"cookies"'] });
  expect(store.requested("https://b.test")).toBeUndefined();
});

it("keeps the JS metadata and the wire brand list in the same order", () => {
  const identity = browserIdentity(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.7977.169 Electron/45.0.0 Safari/537.36",
    { architecture: "arm", bitness: "64", platformVersion: "26.6.2" },
  );
  expect(identity.userAgent).toContain("Chrome/153.0.0.0");
  expect(identity.clientHints?.brands).toBe('"Chromium";v="153", "Not_A Brand";v="8"');
  expect(identity.userAgentMetadata?.brands).toEqual([
    { brand: "Chromium", version: "153" },
    { brand: "Not_A Brand", version: "8" },
  ]);
  expect(identity.userAgentMetadata?.fullVersionList).toEqual([
    { brand: "Chromium", version: "153.0.7977.169" },
    { brand: "Not_A Brand", version: "8.0.0.0" },
  ]);
});

it("builds metadata from a bare engine version for the Playwright surface", () => {
  expect(
    reducedUserAgentMetadata("151.0.7922.34", "macOS", {
      architecture: "arm",
      bitness: "64",
      platformVersion: "26.0.0",
    }),
  ).toEqual({
    brands: [
      { brand: "Chromium", version: "151" },
      { brand: "Not=A?Brand", version: "99" },
    ],
    fullVersionList: [
      { brand: "Chromium", version: "151.0.7922.34" },
      { brand: "Not=A?Brand", version: "99.0.0.0" },
    ],
    fullVersion: "151.0.7922.34",
    platform: "macOS",
    platformVersion: "26.0.0",
    architecture: "arm",
    model: "",
    mobile: false,
    bitness: "64",
  });
  expect(reducedUserAgentMetadata("unknown", "macOS")).toBeUndefined();
});

it("extracts a sanitized Opensteer product token without leaking Electron", async () => {
  const { opensteerProductToken } = await import("./identity.js");
  expect(
    opensteerProductToken(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Opensteer/0.1.763 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36",
    ),
  ).toBe("Opensteer/0.1.763");
  expect(
    opensteerProductToken(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36",
      { name: "Opensteer", version: "0.1.764-beta.1" },
    ),
  ).toBe("Opensteer/0.1.764");
  // Dev Electron binaries report name="Electron" and version="45.5.0"; never adopt Electron's version.
  expect(
    opensteerProductToken("Mozilla/5.0 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36", {
      name: "Electron",
      version: "45.5.0",
    }),
  ).toBe("Opensteer/0.1.0");
  expect(opensteerProductToken("Mozilla/5.0 Electron/45.5.0")).toBe("Opensteer/0.1.0");
});
