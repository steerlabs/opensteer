// @vitest-environment happy-dom
import { act } from "react";
import { desktopRefusal } from "@opensteer/protocol/desktop";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceRemovedScreen, DeviceSignInScreen } from "./device-removed.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function show(screen: React.ReactElement) {
  const page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  await act(async () => root!.render(screen));
}
const press = (label: string) =>
  act(async () => {
    const button = [...document.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    );
    if (!button) throw new Error(`No ${label} in ${document.body.textContent}`);
    button.click();
  });
const alert = () => document.querySelector('[role="alert"]')?.textContent ?? null;
const bridge = () => ({
  cancel: vi.fn(async () => undefined),
  leaveDeployment: vi.fn(async () => undefined),
  retryDeviceConnection: vi.fn(async () => undefined),
  select: vi.fn(async () => undefined),
  setUpDevice: vi.fn(async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:4333");
  }),
});

it("says that signing in again failed, and takes it back on the next try", async () => {
  const failing = bridge();
  await show(
    <DeviceSignInScreen bridge={failing as never} deploymentId={deploymentId} name="Studio" />,
  );
  await press("Sign in");
  expect(alert()).toBe("Couldn't confirm you were signed in.");
  const again = Promise.withResolvers<never>();
  failing.setUpDevice.mockReturnValueOnce(again.promise);
  await press("Sign in");
  expect(alert()).toBeNull();
  await act(async () => again.reject(new Error("still refused")));
  expect(alert()).toBe("Couldn't confirm you were signed in.");
});

it("only opens for the seconds that confirming takes, and offers to leave once it takes long", async () => {
  vi.useFakeTimers();
  try {
    const screen = (confirming: boolean) => (
      <DeviceSignInScreen
        bridge={bridge() as never}
        confirming={confirming}
        deploymentId={deploymentId}
        name="Studio"
      />
    );
    await show(screen(true));
    await act(async () => vi.advanceTimersByTime(9_999));
    expect(document.body.textContent).toContain("Opening Opensteer…");
    expect(document.querySelector("button")).toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(document.body.textContent).toContain("Checking this computer’s connection");
    expect(document.body.textContent).toContain("Leave this Opensteer");
    // A question for the person never waits.
    await act(async () => root!.render(screen(false)));
    expect(document.body.textContent).toContain("Sign in again");
    // The next time it is confirmed, the seconds begin anew.
    await act(async () => root!.render(screen(true)));
    expect(document.body.textContent).toContain("Opening Opensteer…");
    expect(document.querySelector("button")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("says it when the passwords saved on a removed computer stayed there", async () => {
  const kept = "This Mac was removed. The passwords saved on it were kept.";
  const removed = (passwordsKept: boolean) => (
    <DeviceRemovedScreen
      bridge={bridge() as never}
      deploymentId={deploymentId}
      detail={kept}
      name="Studio"
      onConnectAgain={() => undefined}
      passwordsKept={passwordsKept}
      unconfirmed={false}
    />
  );
  await show(removed(false));
  expect(document.body.textContent).not.toContain(kept);
  await show(removed(true));
  expect(document.body.textContent).toContain(kept);
});

it("says the Mac app's own reason when a removed computer can't connect again", async () => {
  const refusing = bridge();
  refusing.setUpDevice.mockRejectedValueOnce(desktopRefusal("Studio is asleep. Wake it first."));
  await show(
    <DeviceRemovedScreen
      bridge={refusing as never}
      deploymentId={deploymentId}
      name="Studio"
      onConnectAgain={() => undefined}
      unconfirmed={false}
    />,
  );
  await press("Connect again");
  expect(alert()).toBe("Studio is asleep. Wake it first.");
});
