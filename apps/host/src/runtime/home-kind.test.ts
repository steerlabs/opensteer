import { expect, it } from "vitest";
import { IdentityConfigSchema, resolveHostHomeKind } from "@opensteer/core";
import { homeHealthKind, personalHomeKind, personalHomeKindOption } from "./home-kind.js";

const managedHome = {} as never;

it("says what kind of Home this is from its own configuration", () => {
  expect(personalHomeKind({ exposure: "networked", managedHome }, "linux")).toBe("cloud-computer");
  expect(personalHomeKind({ exposure: "networked" }, "linux")).toBe("server");
  expect(personalHomeKind({ exposure: "loopback" }, "darwin")).toBe("mac");
  // A loopback Home is the person's own computer, whatever it runs.
  expect(personalHomeKind({ exposure: "loopback" }, "win32")).toBe("windows");
  expect(personalHomeKind({ exposure: "loopback" }, "linux")).toBe("linux");
  expect(personalHomeKindOption({ exposure: "loopback" }, "darwin")).toEqual({
    homeKind: "mac",
    homePlatform: "macos",
  });
  expect(personalHomeKindOption({ exposure: "loopback" }, "win32")).toEqual({
    homePlatform: "windows",
  });
  expect(personalHomeKindOption({ exposure: "loopback" }, "linux")).toEqual({
    homePlatform: "linux",
  });
  // Any other platform says nothing rather than guess.
  expect(personalHomeKind({ exposure: "loopback" }, "freebsd")).toBeUndefined();
  expect(personalHomeKindOption({ exposure: "loopback" }, "freebsd")).toEqual({});
});

it("names a Windows or Linux Home `other` in a health report, whose words predate them", () => {
  expect(homeHealthKind({ exposure: "loopback" }, "darwin")).toBe("mac");
  expect(homeHealthKind({ exposure: "loopback" }, "win32")).toBe("other");
  expect(homeHealthKind({ exposure: "loopback" }, "linux")).toBe("other");
  expect(homeHealthKind({ exposure: "networked" }, "linux")).toBe("server");
});

it("keeps homeKind wire-compatible while resolving additive homePlatform", () => {
  const shape = IdentityConfigSchema.shape.homeKind;
  expect(shape.parse("mac")).toBe("mac");
  expect(shape.parse(undefined)).toBeUndefined();
  expect(resolveHostHomeKind({ homeKind: "mac", homePlatform: "macos" })).toBe("mac");
  expect(resolveHostHomeKind({ homePlatform: "windows" })).toBe("windows");
  expect(resolveHostHomeKind({ homePlatform: "linux" })).toBe("linux");
  expect(resolveHostHomeKind({ homeKind: "server" })).toBe("server");
});
