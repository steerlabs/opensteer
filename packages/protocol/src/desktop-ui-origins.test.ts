import { createId } from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import {
  desktopHostRouteUrl,
  desktopHostStreamErrorRouteUrl,
  desktopPageOrigin,
  isDesktopSystemUiRequired,
  isDesktopUiOrigin,
  parseDesktopHostRoute,
  parseDesktopHostStreamErrorRoute,
} from "./desktop.js";

afterEach(() => vi.unstubAllGlobals());

it("addresses the Host route at the page's own desktop UI origin", () => {
  const id = createId("deployment");
  const hostUrl = new URL("https://home.example/v1/rpc/x?input=1");
  const requestId = "00000000-0000-4000-8000-000000000003";
  expect(desktopPageOrigin()).toBe("app://opensteer");
  expect(desktopHostRouteUrl(id, hostUrl)).toBe(`app://opensteer/host/${id}/v1/rpc/x?input=1`);
  vi.stubGlobal("location", { origin: "app://home-ui" });
  expect(desktopHostRouteUrl(id, hostUrl)).toBe(`app://home-ui/host/${id}/v1/rpc/x?input=1`);
  expect(desktopHostStreamErrorRouteUrl(requestId)).toBe(`app://home-ui/host/error/${requestId}`);
  vi.stubGlobal("location", { origin: "https://evil.test" });
  expect(desktopPageOrigin()).toBe("app://opensteer");

  for (const origin of ["app://opensteer", "app://home-ui"]) {
    expect(isDesktopUiOrigin(origin)).toBe(true);
    expect(parseDesktopHostRoute(`${origin}/host/${id}/v1/rpc/x?input=1`)).toEqual({
      deploymentId: id,
      path: "/v1/rpc/x?input=1",
    });
    expect(parseDesktopHostStreamErrorRoute(`${origin}/host/error/${requestId}`)).toBe(requestId);
  }
  for (const origin of ["app://home-ui.evil", "app://other", "https://home-ui"]) {
    expect(isDesktopUiOrigin(origin)).toBe(false);
    expect(parseDesktopHostRoute(`${origin}/host/${id}/v1/rpc/x`)).toBeNull();
  }
});

it("recognizes main's refusal of a system method to the Home's own UI", () => {
  expect(
    isDesktopSystemUiRequired(
      new Error("Error invoking remote method 'x': Error: system-ui-required: …"),
    ),
  ).toBe(true);
  expect(isDesktopSystemUiRequired(new Error("unreachable"))).toBe(false);
  expect(isDesktopSystemUiRequired("system-ui-required")).toBe(false);
});
