import { readFileSync } from "node:fs";
import { describe, expect, it, test } from "vitest";
import {
  isFirstStep,
  layoutRoute,
  presentedFrom,
  routesAbove,
  routeShown,
} from "./navigation-presentations.js";

const stack = (...names: string[]) => ({
  index: names.length - 1,
  routes: names.map((name, index) => ({ key: `${name}-${index}`, name })),
});

test("a page stays drawn under sheets, and under modals only where a modal is a card", () => {
  const underTabs = stack("Home", "WorkspaceBrowser", "BrowserTabs");
  expect(routeShown(underTabs, "WorkspaceBrowser-1", "ios")).toBe(true);
  expect(routeShown(underTabs, "WorkspaceBrowser-1", "android")).toBe(true);
  expect(routeShown(underTabs, "Home-0", "ios")).toBe(false);

  const underFlow = stack("WorkspaceBrowser", "PluginConnect");
  expect(routeShown(underFlow, "WorkspaceBrowser-0", "ios")).toBe(true);
  expect(routeShown(underFlow, "WorkspaceBrowser-0", "android")).toBe(false);

  // A screen pushed inside a flow is presented as a modal too, as the native stack does.
  const insideFlow = stack("WorkspaceBrowser", "PluginConnect", "Thread");
  expect(routeShown(insideFlow, "WorkspaceBrowser-0", "ios")).toBe(true);
  expect(routeShown(insideFlow, "WorkspaceBrowser-0", "android")).toBe(false);

  // A page pushed over another, as a popup is, covers it; a sheet over that one does not uncover it.
  const underPopup = stack("WorkspaceBrowser", "WorkspaceBrowser", "BrowserTabs");
  expect(routeShown(underPopup, "WorkspaceBrowser-0", "ios")).toBe(false);
  expect(routeShown(underPopup, "WorkspaceBrowser-1", "ios")).toBe(true);
  expect(routeShown(underPopup, "Gone", "ios")).toBe(false);
  expect(routesAbove(underPopup, "WorkspaceBrowser-0")).toBe(2);
  expect(routesAbove(underPopup, "Gone")).toBeNull();
});

test("every screen's presentation is named in the presentation map", () => {
  const source = readFileSync(new URL("./navigation.tsx", import.meta.url), "utf8");
  expect(source).not.toMatch(/presentation:\s*["']/);
});

/*
 * Where the presented flow over the stack begins. What can go wrong: a page
 * pushed inside a modal is taken for a screen of the stack, so leaving the
 * flow strands part of it, or the layout and the sidebar follow a page the
 * shell does not hold.
 */
describe("the presented flow", () => {
  it("starts at the first sheet or modal, and takes in every screen over it", () => {
    expect(presentedFrom(stack("Home", "Thread"))).toBe(-1);
    expect(presentedFrom(stack("Home", "Thread", "AgentAuthorization"))).toBe(2);
    // Settings, every page under it and a device's page are pushed, never presented.
    expect(
      presentedFrom(stack("Home", "Deployment", "SettingsPlugins", "PluginDetail", "Chrome")),
    ).toBe(-1);
    expect(presentedFrom(stack("Home", "Thread", "SettingsDeviceDetail", "WorkspaceBrowser"))).toBe(
      -1,
    );
    expect(presentedFrom(stack("Deployments", "Settings", "SettingsAiSharing"))).toBe(-1);
    expect(presentedFrom(stack("Home", "QuietlyMoved"))).toBe(1);
    expect(presentedFrom(stack("Home", "Add"))).toBe(1);
    expect(presentedFrom(stack("Deployments", "Add"))).toBe(1);
  });

  it("leaves the screen beneath it in charge of the layout", () => {
    expect(layoutRoute(stack("Home", "Thread"))?.name).toBe("Thread");
    expect(layoutRoute(stack("Home", "Thread", "AgentAuthorization"))?.name).toBe("Thread");
    expect(layoutRoute(stack("Home", "Add"))?.name).toBe("Home");
    expect(layoutRoute(stack("Home", "Thread", "RunningNow"))?.name).toBe("Thread");
  });
});

/*
 * Which step of a flow that is its own stack carries the flow's way out. What can go wrong: a
 * flow opened straight at a later step (the pairing form, from a link) shows Back to a step it
 * never had, or a pushed step shows Cancel beside the platform's Back, two ways out.
 */
describe("a flow's steps", () => {
  it("gives the way out to the step the flow opened at, whichever that is", () => {
    const fromDoors = stack("AddDeployment", "AddServer");
    expect(isFirstStep(fromDoors, "AddDeployment-0")).toBe(true);
    expect(isFirstStep(fromDoors, "AddServer-1")).toBe(false);

    const fromLink = stack("AddPersonal");
    expect(isFirstStep(fromLink, "AddPersonal-0")).toBe(true);
    const thenServer = stack("AddPersonal", "AddServer");
    expect(isFirstStep(thenServer, "AddPersonal-0")).toBe(true);
    expect(isFirstStep(thenServer, "AddServer-1")).toBe(false);
  });
});
