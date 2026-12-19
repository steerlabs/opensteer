// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { ShellContext } from "../app-shell.js";
import { desktopWithPermissions } from "../devices/device-permissions.test-support.js";
import { ComputerUseStep, computerUseNeedsMacos } from "./computer-use-step.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

async function open(desktop: ReturnType<typeof desktopWithPermissions>, unread: ReactNode = null) {
  const onDone = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const shell = {
    desktopBridge: desktop.bridge,
    desktopDeployment: null,
    snapshot: { machines: [] },
  } as unknown as ShellContext;
  await act(async () =>
    root!.render(
      <ShellContext value={shell}>
        <ComputerUseStep onDone={onDone} progress={{ journey: "start", step: 2 }} unread={unread} />
      </ShellContext>,
    ),
  );
  return onDone;
}

const buttons = () => [...document.querySelectorAll("button")].map((button) => button.textContent);
const press = async (name: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((el) => el.textContent === name)!.click(),
  );
const rows = () => [...document.querySelectorAll("li.setup-row")].map((row) => row.textContent);

it("asks macOS for just what is still off, and only when pressed", async () => {
  const desktop = desktopWithPermissions({
    accessibility: "denied",
    "full-disk-access": "denied",
    "screen-recording": "granted",
  });
  await open(desktop);
  expect(rows()).toEqual(["See your appsScreen RecordingOn", "Click and typeAccessibility"]);
  expect(desktop.turnOnPermissions).not.toHaveBeenCalled();
  await press("Turn on");
  expect(desktop.turnOnPermissions).toHaveBeenCalledWith({ permissions: ["accessibility"] });
});

it("becomes Continue by itself once macOS allows both", async () => {
  const desktop = desktopWithPermissions({
    accessibility: "denied",
    "screen-recording": "denied",
  });
  const onDone = await open(desktop);
  expect(buttons()).toEqual(["Skip for now", "Turn on"]);
  await desktop.say({ accessibility: "denied", "screen-recording": "granted" });
  expect(buttons()).toEqual(["Skip for now", "Turn on"]);
  await desktop.say({ accessibility: "granted", "screen-recording": "granted" });
  expect(buttons()).toEqual(["Continue"]);
  await press("Continue");
  expect(onDone).toHaveBeenCalledWith(true);
  expect(desktop.turnOnPermissions).not.toHaveBeenCalled();
});

it("can be skipped, which asks macOS for nothing", async () => {
  const desktop = desktopWithPermissions({
    accessibility: "denied",
    "screen-recording": "denied",
  });
  const onDone = await open(desktop);
  await press("Skip for now");
  expect(onDone).toHaveBeenCalledWith(false);
  expect(desktop.turnOnPermissions).not.toHaveBeenCalled();
});

it("never says a permission is on that macOS hasn't answered for", async () => {
  const desktop = desktopWithPermissions({ "screen-recording": "granted" });
  await open(desktop);
  expect(rows()).toEqual(["See your appsScreen RecordingOn", "Click and typeAccessibility"]);
  await press("Turn on");
  expect(desktop.turnOnPermissions).toHaveBeenCalledWith({ permissions: ["accessibility"] });
});

it("asks for nothing while what agents may use here can't be read", async () => {
  const desktop = desktopWithPermissions({ accessibility: "denied" });
  const onDone = await open(desktop, <p>Couldn't load access settings.</p>);
  expect(rows()).toEqual([]);
  await press("Turn on");
  expect(desktop.turnOnPermissions).not.toHaveBeenCalled();
  await press("Skip for now");
  expect(onDone).toHaveBeenCalledWith(false);
});

it("says why Computer Use can't be turned on at all, and lets the person go on", async () => {
  const computerUseOff = "This build isn’t signed, so macOS can’t allow it.";
  const onDone = await open(
    desktopWithPermissions({ accessibility: "denied" }, { computerUseOff }),
  );
  expect(document.body.textContent).toContain(computerUseOff);
  expect(buttons()).toEqual(["Continue"]);
  await press("Continue");
  expect(onDone).toHaveBeenCalledWith(false);
});

it("is a step only on a Mac that keeps its apps from agents", async () => {
  const needs = (desktop: ReturnType<typeof desktopWithPermissions>) =>
    computerUseNeedsMacos(desktop.bridge as unknown as OpensteerDesktopBridge);
  expect(
    await needs(desktopWithPermissions({ accessibility: "granted", "screen-recording": "denied" })),
  ).toBe(true);
  expect(
    await needs(
      desktopWithPermissions({
        accessibility: "granted",
        "full-disk-access": "denied",
        "screen-recording": "granted",
      }),
    ),
  ).toBe(false);
  // Windows and Linux have nothing of the kind to turn on.
  expect(await needs(desktopWithPermissions({}))).toBe(false);
  const silent = desktopWithPermissions({});
  silent.devicePermissions.mockRejectedValue(new Error("The helper is gone."));
  expect(await needs(silent)).toBe(false);
});
