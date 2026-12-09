import { createId } from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import {
  DesktopOpenHostWebSocketInputSchema,
  desktopHostRouteUrl,
  desktopHomeUiDeploymentId,
  desktopHomeUiOrigin,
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
  const homeUi = desktopHomeUiOrigin(id);
  expect(desktopPageOrigin()).toBe("app://opensteer");
  expect(desktopHostRouteUrl(id, hostUrl)).toBe(`app://opensteer/host/${id}/v1/rpc/x?input=1`);
  vi.stubGlobal("location", { origin: homeUi });
  expect(desktopHostRouteUrl(id, hostUrl)).toBe(`${homeUi}/host/${id}/v1/rpc/x?input=1`);
  expect(desktopHostStreamErrorRouteUrl(requestId)).toBe(`${homeUi}/host/error/${requestId}`);
  vi.stubGlobal("location", { origin: "https://evil.test" });
  expect(desktopPageOrigin()).toBe("app://opensteer");

  for (const origin of ["app://opensteer", homeUi]) {
    expect(isDesktopUiOrigin(origin)).toBe(true);
    expect(parseDesktopHostRoute(`${origin}/host/${id}/v1/rpc/x?input=1`)).toEqual({
      deploymentId: id,
      path: "/v1/rpc/x?input=1",
    });
    expect(parseDesktopHostStreamErrorRoute(`${origin}/host/error/${requestId}`)).toBe(requestId);
  }
  for (const origin of [
    "app://home-ui",
    `${homeUi}.evil`,
    "app://home-ui-not-a-home",
    "app://other",
    `https://${homeUi.slice("app://".length)}`,
  ]) {
    expect(isDesktopUiOrigin(origin)).toBe(false);
    expect(parseDesktopHostRoute(`${origin}/host/${id}/v1/rpc/x`)).toBeNull();
  }
  for (const dotPath of [
    "/v1/rpc/./commands.dispatch",
    "/v1/rpc/../v1/rpc/commands.dispatch",
    "/v1/.",
    "/v1/..",
  ]) {
    expect(parseDesktopHostRoute(`app://opensteer/host/${id}${dotPath}`), dotPath).toBeNull();
    expect(parseDesktopHostRoute(`${homeUi}/host/${id}${dotPath}`), dotPath).toBeNull();
    expect(
      DesktopOpenHostWebSocketInputSchema.safeParse({ expectedDeploymentId: id, path: dotPath })
        .success,
      dotPath,
    ).toBe(false);
  }
  expect(
    DesktopOpenHostWebSocketInputSchema.safeParse({
      expectedDeploymentId: id,
      path: "/v1/ws?ref=../ok",
    }).success,
  ).toBe(true);
  expect(parseDesktopHostRoute(`${homeUi}/host/${id}/v1/rpc/x?ref=../ok`)).toEqual({
    deploymentId: id,
    path: "/v1/rpc/x?ref=../ok",
  });
});

it("gives each Home's own UI an origin of its own", () => {
  const first = createId("deployment");
  const second = createId("deployment");
  expect(desktopHomeUiOrigin(first)).toMatch(/^app:\/\/home-ui-[0-9a-f-]{36}$/u);
  expect(desktopHomeUiOrigin(first)).not.toBe(desktopHomeUiOrigin(second));
  expect(desktopHomeUiDeploymentId(desktopHomeUiOrigin(first))).toBe(first);
  expect(desktopHomeUiDeploymentId("app://opensteer")).toBeNull();
  expect(desktopHomeUiDeploymentId(`${desktopHomeUiOrigin(first)}/`)).toBeNull();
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
