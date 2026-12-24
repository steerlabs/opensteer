// @vitest-environment happy-dom
import type { MacPermission } from "@opensteer/core";
import type { DesktopPermissionGuide } from "@opensteer/protocol/desktop";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PermissionGuideDragPage,
  PermissionGuidePage,
  type PermissionGuideBridge,
} from "./permission-guide.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let resized: (() => void) | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(changed: () => void) {
        resized = changed;
      }
      observe() {}
      disconnect() {
        resized = null;
      }
    },
  );
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  window.location.hash = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function guideFor(
  step: DesktopPermissionGuide["step"],
  permission: MacPermission = "screen-recording",
  covers: readonly MacPermission[] = [permission],
  on: readonly MacPermission[] = step === "done" ? [permission] : [],
  asksHowMuch?: true,
): DesktopPermissionGuide {
  return {
    app: {
      iconPng: null,
      name: permission === "full-disk-access" ? "Opensteer" : "Opensteer Computer Use",
    },
    ...(asksHowMuch ? { asksHowMuch } : {}),
    permission,
    permissions: covers.map((key) => ({ on: on.includes(key), permission: key })),
    step,
  };
}

async function open(
  first: DesktopPermissionGuide | null | Promise<DesktopPermissionGuide | null>,
  Page: typeof PermissionGuidePage = PermissionGuidePage,
) {
  const listeners = new Set<(guide: DesktopPermissionGuide | null) => void>();
  const bridge = {
    onPermissionGuideChanged: (listener: (guide: DesktopPermissionGuide | null) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    permissionGuide: async () => first,
    permissionGuideClose: vi.fn(async () => undefined),
    permissionGuideFit: vi.fn(async (_input: { height: number }) => undefined),
    permissionGuideStartDrag: vi.fn(async () => undefined),
  } satisfies PermissionGuideBridge;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <StrictMode>
        <Page bridge={bridge} />
      </StrictMode>,
    ),
  );
  return {
    bridge,
    show: async (guide: DesktopPermissionGuide | null) =>
      act(async () => {
        for (const listener of listeners) listener(guide);
      }),
  };
}

const said = () => document.querySelector('[role="status"]')?.textContent;
const listed = () => [...document.querySelectorAll("li")].map((row) => row.textContent);
const close = () => document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
const icon = () => document.querySelector<HTMLElement>("[draggable='true']");

it.each([
  ["drag", "screen-recording", "Drag this icon into the list"],
  ["switch", "screen-recording", "Turn on Opensteer Computer Use"],
  [
    "open",
    "full-disk-access",
    "Click Full Disk AccessThen click + under the list. Agents that run commands can then also read Messages and other private files.",
  ],
  ["choose", "full-disk-access", "Drag this icon into the windowThen click Add."],
  ["add", "accessibility", "Click + under the listThen choose Opensteer Computer Use."],
  [
    "allow",
    "accessibility",
    "Click Override System ProtectionsA red warning comes next. Apple shows it for any app that needs this.",
  ],
  [
    "allow",
    "full-disk-access",
    "Click Bypass System ProtectionsA red warning comes next. Apple shows it for any app that needs this.",
  ],
  [
    "confirm",
    "accessibility",
    "Click every red OKScroll down for the rest, then click Allow System & App Protection Override.",
  ],
  [
    "confirm",
    "full-disk-access",
    "Click every red OKScroll down for the rest, then click Turn On Full Disk Access.",
  ],
] as const)("says what to do at %s for %s, and can be closed", async (step, permission, words) => {
  const { bridge } = await open(guideFor(step, permission));
  expect(said()).toBe(words);
  // Only the icon macOS takes can be picked up, and only while that is the step.
  expect(icon() !== null).toBe(step === "drag" || step === "choose");
  await act(async () => close()!.click());
  expect(bridge.permissionGuideClose).toHaveBeenCalledOnce();
});

it("says what is on once it is, with nothing left to close", async () => {
  await open(guideFor("done", "full-disk-access"));
  expect(said()).toBe("Full Disk Access is on");
  expect(close()).toBeNull();
  expect(listed()).toEqual([]);
});

it("lists several permissions with what is on, and counts down to the last", async () => {
  const covers = ["screen-recording", "accessibility", "full-disk-access"] as const;
  const { show } = await open(guideFor("switch", "screen-recording", covers));
  expect(listed()).toEqual(["Screen Recording", "Accessibility", "Files and commands"]);
  await show(guideFor("done", "screen-recording", covers));
  expect(said()).toBe("2 more to go");
  expect(listed()).toEqual(["Screen RecordingOn", "Accessibility", "Files and commands"]);
  expect(close()).not.toBeNull();
  await show(guideFor("add", "accessibility", covers, ["screen-recording"]));
  expect(listed()[1]).toBe("Accessibility1 of 3");
  await show(guideFor("allow", "accessibility", covers, ["screen-recording"]));
  expect(listed()[1]).toBe("Accessibility2 of 3");
  await show(guideFor("confirm", "accessibility", covers, ["screen-recording"]));
  expect(listed()[1]).toBe("Accessibility3 of 3");
  await show(guideFor("choose", "full-disk-access", covers));
  expect(listed()[2]).toBe("Files and commands2 of 4");
  await show(guideFor("done", "accessibility", covers, ["screen-recording", "accessibility"]));
  expect(said()).toBe("One more to go");
  await show(guideFor("done", "full-disk-access", covers, covers));
  expect(said()).toBe("Full Disk Access is on");
});

it("says which of macOS's buttons reopens the app, with the permission shown as on", async () => {
  const covers = ["screen-recording", "accessibility"] as const;
  const { show } = await open(guideFor("done", "screen-recording", covers));
  await show(guideFor("reopen", "screen-recording", covers, ["screen-recording"]));
  expect(said()).toBe("Click Quit & Reopen");
  expect(listed()).toEqual(["Screen RecordingOn", "Accessibility"]);
  expect(close()).not.toBeNull();
});

it.each([
  ["Opensteer Messages", "confirm", undefined, "Click Quit Now"],
  ["Opensteer Messages", "switch", true, "Click Quit Now"],
  ["Opensteer Messages", "switch", undefined, "Click Quit & Reopen"],
  // Opensteer itself stays open: it has the access at once, and agents may be working.
  ["Opensteer", "confirm", undefined, "Click Quit LaterOpensteer can already use it."],
  ["Opensteer", "switch", true, "Click Quit LaterOpensteer can already use it."],
  ["Opensteer", "switch", undefined, "Click LaterOpensteer can already use it."],
] as const)(
  "names the button to click for %s after %s (asksHowMuch=%s)",
  async (name, step, asksHowMuch, words) => {
    const key = "full-disk-access";
    const of = (guide: DesktopPermissionGuide): DesktopPermissionGuide =>
      name === "Opensteer" ? guide : { ...guide, app: { iconPng: null, name }, plugin: true };
    const { show } = await open(of(guideFor(step, key, [key], [], asksHowMuch)));
    await show(of(guideFor("done", key, [key], [key], asksHowMuch)));
    await show(of(guideFor("reopen", key, [key], [key], asksHowMuch)));
    expect(said()).toBe(words);
  },
);

it("names the plugin a permission is for, and warns only of Opensteer's own access", async () => {
  const covers = ["full-disk-access", "contacts"] as const;
  const messages = { app: { iconPng: null, name: "Opensteer Messages" }, plugin: true } as const;
  const { show } = await open({ ...guideFor("switch", "full-disk-access", covers), ...messages });
  expect(said()).toBe("Turn on Opensteer Messages");
  expect(listed()).toEqual(["Full Disk Access", "Contacts"]);
  await show({ ...guideFor("done", "contacts", covers, covers), ...messages });
  expect(said()).toBe("Messages is on");
  await show(guideFor("switch", "full-disk-access"));
  expect(said()).toContain("Agents that run commands can then also read Messages");
});

it("doesn't count one the person refused as still to go", async () => {
  // macOS asked for Contacts in its own words and was told no; nothing comes after Automation.
  await open(guideFor("done", "automation", ["contacts", "automation"]));
  expect(said()).toBe("Sending messages is on");
  expect(close()).toBeNull();
});

it("tells a screen reader each step from the one region it keeps", async () => {
  const { show } = await open(guideFor("drag"));
  const region = document.querySelector('[role="status"]');
  await show(guideFor("done"));
  expect(document.querySelector('[role="status"]')).toBe(region);
  expect(region?.textContent).toBe("Computer Use is on");
});

it("hands macOS the app itself when its icon is dragged", async () => {
  const { bridge } = await open(guideFor("drag"));
  expect(icon()!.getAttribute("aria-label")).toBe("Opensteer Computer Use");
  const drag = new Event("dragstart", { bubbles: true, cancelable: true });
  await act(async () => icon()!.dispatchEvent(drag));
  expect(bridge.permissionGuideStartDrag).toHaveBeenCalledOnce();
  // The page's own drag would carry a picture, which the list refuses.
  expect(drag.defaultPrevented).toBe(true);
});

it("keeps its window as tall as its card, shadow included, as what it shows changes", async () => {
  let height = 216;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
  vi.spyOn(window, "getComputedStyle").mockReturnValue({
    marginBottom: "24px",
    marginTop: "24px",
  } as CSSStyleDeclaration);
  const { bridge, show } = await open(guideFor("drag"));
  expect(bridge.permissionGuideFit).toHaveBeenLastCalledWith({ height: 264 });
  height = 334;
  await show(guideFor("add", "accessibility", ["screen-recording", "accessibility"]));
  act(() => resized?.());
  expect(bridge.permissionGuideFit).toHaveBeenLastCalledWith({ height: 382 });
});

it("shows a step that came while it was still asking for the first", async () => {
  const first = Promise.withResolvers<DesktopPermissionGuide | null>();
  const { show } = await open(first.promise);
  await show(guideFor("done"));
  await act(async () => first.resolve(guideFor("drag")));
  expect(said()).toBe("Computer Use is on");
});

it("keeps what it last said while its window closes", async () => {
  const { show } = await open(guideFor("done"));
  await show(null);
  expect(said()).toBe("Computer Use is on");
});

it("has Close in the keyboard's way and nothing else", async () => {
  await open(guideFor("drag"));
  const reachable = [...document.querySelectorAll<HTMLElement>("button, a, input, [tabindex]")];
  expect(reachable).toEqual([close()]);
  close()!.focus();
  expect(document.activeElement).toBe(close());
});

it("shows the icon's way from the corner main starts it at, and says nothing of it", async () => {
  window.location.hash = "#left-up";
  await open(guideFor("drag"), PermissionGuideDragPage);
  const move = document.querySelector(".permission-guide-drag")!;
  expect(move.className).toBe("permission-guide-drag is-left is-up");
  expect(move.getAttribute("aria-hidden")).toBe("true");
  window.location.hash = "#right-down";
  await act(async () => window.dispatchEvent(new Event("hashchange")));
  expect(move.className).toBe("permission-guide-drag");
});
