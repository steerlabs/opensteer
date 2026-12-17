// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { SignOutDialog } from "./place-account.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const studio = { deploymentId: "studio", name: "Studio" };
const lab = { deploymentId: "lab", name: "Lab" };
const text = () => document.body.textContent ?? "";
function button(label: string) {
  const match = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );
  if (!match) throw new Error(`Missing ${label} in ${text()}`);
  return match;
}
const click = (label: string) => act(async () => button(label).click());

async function show({
  preview = async () => [],
  main = false,
  elsewhere = false,
}: {
  preview?: OpensteerDesktopBridge["accountSignOutPreview"];
  main?: boolean;
  elsewhere?: boolean;
} = {}) {
  const close = vi.fn();
  const confirm = vi.fn(async (): Promise<void> => {});
  const bridge = { accountSignOutPreview: vi.fn(preview) };
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  const render = (subject: string) =>
    act(async () =>
      root!.render(
        <SignOutDialog
          bridge={bridge}
          onClose={close}
          onConfirm={confirm}
          snapshot={
            {
              account: { available: true, email: "ada@example.test", status: "signed-in", subject },
              mainComputer: {
                here: main ? "main" : "none",
                elsewhere: elsewhere ? { deploymentId: "studio", name: "Studio" } : null,
                // A computer the account's Opensteer elsewhere already counts as one of its own.
                ...(elsewhere ? { joined: true } : {}),
              },
            } as DeploymentAccessSnapshot
          }
        />,
      ),
    );
  await render("ada");
  return { bridge, close, confirm, render };
}

it("waits for the membership list and retries a failed read in place", async () => {
  const read = Promise.withResolvers<readonly (typeof studio)[]>();
  const { bridge, confirm } = await show({ elsewhere: true, preview: () => read.promise });
  // A computer already added reads as one signing out removes, before the list says so.
  expect(text()).toContain("Sign out and remove this computer?");
  expect(button("Sign out and remove").disabled).toBe(true);
  expect(text()).toContain("Checking what signing out changes");
  await act(async () => read.reject(new Error("Could not read memberships")));
  expect(button("Sign out and remove").disabled).toBe(true);
  expect(text()).toContain("couldn’t check what signing out removes");
  expect(confirm).not.toHaveBeenCalled();
  bridge.accountSignOutPreview.mockResolvedValue([studio]);
  await click("Try again");
  expect(text()).toContain(
    "Opensteer’s browser profiles and saved passwords on this computer are deleted.",
  );
  // The account's Opensteer is named after a person; without the computer's own name, the
  // computer it runs on goes unnamed.
  expect(text()).toContain("Your agents keep running on your other computer.");
  expect(text()).not.toContain("running on Studio");
  expect(button("Sign out and remove").className).toContain("btn--destructive");
  expect(button("Sign out and remove").disabled).toBe(false);
  await click("Sign out and remove");
  expect(confirm).toHaveBeenCalledOnce();
});

it("says the agents pause on the computer they run on, and keeps the confirmation open until the stop finishes", async () => {
  const { close, confirm } = await show({ main: true });
  expect(text()).toContain("Sign out and pause your agents?");
  expect(text()).toContain("They pause until you sign in here again.");
  expect(text()).toContain("Tasks and files stay on this computer.");
  expect(text()).not.toContain("main computer");
  expect(text()).not.toContain("browser profiles");
  const stop = Promise.withResolvers<void>();
  confirm.mockImplementationOnce(() => stop.promise);
  const action = button("Sign out");
  // Nothing is deleted, so nothing is red.
  expect(action.className).toContain("btn--primary");
  await act(async () => {
    action.click();
    action.click();
  });
  expect(button("Signing out…").disabled).toBe(true);
  expect(button("Cancel").disabled).toBe(true);
  await act(async () =>
    action.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(close).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledOnce();
  await act(async () => stop.resolve());
  expect(close).toHaveBeenCalledOnce();
});

it("requires a fresh confirmation if the list of what it leaves changes while the dialog is open", async () => {
  const { bridge, confirm } = await show({ main: true, preview: async () => [studio] });
  expect(text()).toContain("browser profiles and saved passwords on this computer are deleted");
  expect(button("Sign out").className).toContain("btn--destructive");
  bridge.accountSignOutPreview.mockResolvedValue([studio, lab]);
  await click("Sign out");
  expect(confirm).not.toHaveBeenCalled();
  expect(text()).toContain("Your devices changed");
  await click("Sign out");
  expect(confirm).toHaveBeenCalledOnce();
});

it("focuses Cancel, so Return never signs out by itself", async () => {
  await show({ main: true });
  expect(document.activeElement).toBe(button("Cancel"));
});

it("stays open and says so when signing out doesn’t finish, then closes once it does", async () => {
  const { close, confirm } = await show();
  expect(text()).not.toContain("main computer");
  confirm.mockRejectedValueOnce(new Error("Stop failed"));
  await click("Sign out");
  expect(text()).toContain("Signing out didn’t finish");
  expect(close).not.toHaveBeenCalled();
  await click("Sign out");
  expect(close).toHaveBeenCalledOnce();
});

it("dismisses a stale confirmation if the signed-in account changes", async () => {
  const { close, confirm, render } = await show();
  await render("bea");
  expect(close).toHaveBeenCalledOnce();
  expect(button("Sign out").disabled).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
});

it("lets the owner back out without stopping the host", async () => {
  const { close, confirm } = await show({ main: true });
  await click("Cancel");
  expect(close).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});
