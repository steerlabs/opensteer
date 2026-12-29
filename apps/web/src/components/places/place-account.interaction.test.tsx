// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { composerDraftKey, composerDrafts } from "../composer-drafts.js";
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
  hereName = null,
  elsewhere = false,
}: {
  preview?: OpensteerDesktopBridge["accountSignOutPreview"];
  main?: boolean;
  hereName?: string | null;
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
                hereName,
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

it.each([
  { kind: "plain", main: false, leaves: [] },
  { kind: "pause", main: true, leaves: [] },
  { kind: "remove", main: false, leaves: [studio] },
  { kind: "pause and remove", main: true, leaves: [studio, lab] },
])("warns about the drafts it clears at sign-out ($kind)", async ({ main, leaves }) => {
  const key = composerDraftKey(
    { deploymentId: "lab", userId: "ada" },
    { kind: "task", draftId: "first" },
  );
  const draft = {
    text: "Unsent",
    files: [{ mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 3 }],
  };
  await composerDrafts.update(key, draft);
  await show({ main, preview: async () => leaves });
  const question = text();
  expect(composerDrafts.read(key)).toMatchObject(draft);
  await click(!main && leaves.length ? "Sign out and remove" : "Sign out");
  await vi.waitFor(() => expect(composerDrafts.read(key)).toBeNull());
  expect(question).toContain("You may lose unsent drafts and their attachments in this app.");
  expect(question).not.toContain("Nothing on this computer is deleted");
});

it("warns about possible draft loss, and leaves none even when the app cannot clear its drafts", async () => {
  const key = composerDraftKey(
    { deploymentId: "studio", userId: "ada" },
    { kind: "task", draftId: "kept" },
  );
  await composerDrafts.update(key, { text: "Still here" });
  const clear = vi
    .spyOn(composerDrafts, "clearAll")
    .mockRejectedValueOnce(new Error("Storage unavailable"));
  try {
    const { close } = await show();
    const question = text();
    await click("Sign out");
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(clear).toHaveBeenCalledOnce();
    expect(Object.keys(window.localStorage).some((name) => name.includes("composer-draft"))).toBe(
      false,
    );
    expect(question).not.toContain("Signing out clears");
    expect(question).toContain("You may lose unsent drafts and their attachments in this app.");
  } finally {
    clear.mockRestore();
    await composerDrafts.clearAll();
  }
});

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
    "Once this computer is removed from Studio, agents lose access and linked Opensteer sign-ins end.",
  );
  expect(text()).toContain("You lose the browser profiles kept here for that Opensteer.");
  expect(text()).toContain("Local copies may remain until Opensteer restarts.");
  expect(button("Sign out and remove").className).toContain("btn--destructive");
  expect(button("Sign out and remove").disabled).toBe(false);
  await click("Sign out and remove");
  expect(confirm).toHaveBeenCalledOnce();
});

it("warns that signing out fails this computer’s work and pauses its automations", async () => {
  await show({ elsewhere: true, preview: async () => [studio] });
  expect(button("Sign out and remove").disabled).toBe(false);
  expect(text()).toContain(
    "Once this computer is removed from Studio, agents lose access and linked Opensteer sign-ins end.",
  );
  expect(text()).toContain("Its waiting and running tasks fail");
  expect(text()).toMatch(/automations (will )?pause/i);
  expect(text()).not.toContain("Your agents keep running");
});

it.each([
  { hereName: "Workshop", hosted: "Workshop", leaves: [studio, lab], names: "Studio and Lab" },
  { hereName: null, hosted: "the Opensteer on this computer", leaves: [studio], names: "Studio" },
])(
  "separates the pause in $hosted from work lost in other Homes",
  async ({ hereName, hosted, leaves, names }) => {
    await show({ main: true, hereName, preview: async () => leaves });
    expect(text()).toContain(`Agents in ${hosted} pause until you sign in here again.`);
    expect(text()).toContain("Its tasks and files stay on this computer.");
    expect(text()).toContain(
      "Even idle tasks may never run again. Adding the computer back won’t restore them.",
    );
    expect(text()).toContain(
      `Once this computer is removed from ${names}, agents lose access and linked Opensteer sign-ins end.`,
    );
    expect(text()).toContain(
      leaves.length === 1
        ? "You lose the browser profiles kept here for that Opensteer."
        : "You lose the browser profiles kept here for those Opensteers.",
    );
    expect(text()).toContain("Local copies may remain until Opensteer restarts.");
    expect(button("Sign out").className).toContain("btn--destructive");
  },
);

it.each(["MacIntel", "Win32"])(
  "warns about possible loss of saved passwords only on a Mac at account sign-out (%s)",
  async (platform) => {
    vi.stubGlobal("navigator", { platform });
    try {
      await show({ elsewhere: true, preview: async () => [studio] });
      expect(text()).toContain("browser profiles");
      if (platform === "MacIntel") {
        expect(text()).toMatch(/tries to (erase|delete).*passwords, cards and iPhone passcodes/i);
        expect(text()).toContain("other Opensteers");
        expect(text()).toMatch(/screen control through this Mac stops/i);
      } else {
        expect(text()).not.toMatch(/passwords|passcodes|cards|through this Mac/i);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("says the agents pause on the computer they run on, and keeps the confirmation open until the stop finishes", async () => {
  const { close, confirm } = await show({ main: true });
  expect(text()).toContain("Sign out and pause your agents?");
  expect(text()).toContain("They pause until you sign in here again.");
  expect(text()).toContain("Tasks and files stay on this computer.");
  expect(text()).not.toMatch(
    /idle tasks may never run again|linked Opensteer sign-ins|once this computer is removed/i,
  );
  expect(text()).not.toContain("main computer");
  expect(text()).not.toMatch(
    /browser profiles|passwords|tasks waiting|automations|fail|local copies/i,
  );
  const stop = Promise.withResolvers<void>();
  confirm.mockImplementationOnce(() => stop.promise);
  const action = button("Sign out");
  // No device is removed.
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
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it("requires a fresh confirmation if the list of what it leaves changes while the dialog is open", async () => {
  const { bridge, confirm } = await show({ main: true, preview: async () => [studio] });
  expect(text()).toContain("You lose the browser profiles kept here for that Opensteer.");
  expect(button("Sign out").className).toContain("btn--destructive");
  bridge.accountSignOutPreview.mockResolvedValue([studio, lab]);
  await click("Sign out");
  expect(confirm).not.toHaveBeenCalled();
  expect(text()).toContain("Your devices changed");
  expect(text()).toContain(
    "Once this computer is removed from Studio and Lab, agents lose access and linked Opensteer sign-ins end.",
  );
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
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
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
