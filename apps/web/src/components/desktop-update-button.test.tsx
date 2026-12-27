// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  DesktopUpdateMode,
  DesktopUpdateState,
  DesktopUpdatesBridge,
} from "@opensteer/protocol/desktop";
import { DesktopUpdateButton, DesktopUpdateFeedback } from "./desktop-update-button.js";
import { DesktopUpdatesRow } from "./settings/sections/desktop-updates.js";
import { PopUpProvider } from "./pop-up.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("offers stage, progress, install, and settings actions through the unified update command", async () => {
  let current: DesktopUpdateState = {
    status: "idle",
    channel: "stable",
    latestVersion: null,
    currentVersion: "0.1.396",
    availableVersion: null,
    downloadPercent: null,
    failed: null,
  };
  const state = (change: Partial<DesktopUpdateState>): DesktopUpdateState => ({
    status: "idle",
    channel: "stable",
    latestVersion: null,
    currentVersion: "0.1.396",
    availableVersion: "0.1.397",
    downloadPercent: null,
    failed: null,
    ...change,
  });
  let push!: (value: DesktopUpdateState) => void;
  const bridge = {
    get: vi.fn(async () => current),
    onChanged: (listener) => {
      push = (next) => {
        current = next;
        listener(next);
      };
      return () => undefined;
    },
    setChannel: vi.fn(async (channel) => {
      const next = state({ channel });
      current = next;
      return next;
    }),
    update: vi.fn(async (_mode: DesktopUpdateMode) => current),
  } satisfies DesktopUpdatesBridge;
  Object.assign(window, { opensteerDesktop: { updates: bridge } });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (sidebar: boolean) =>
    act(async () =>
      root.render(
        <PopUpProvider>
          <DesktopUpdateFeedback />
          <DesktopUpdatesRow />
          {sidebar ? <DesktopUpdateButton /> : null}
        </PopUpProvider>,
      ),
    );
  await render(true);
  expect(bridge.get).toHaveBeenCalledOnce();
  expect(container.querySelector("button.sidebar__update")).toBeNull();
  const button = () => container.querySelector<HTMLButtonElement>(".sidebar__update")!;
  const settingsAction = () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => !candidate.classList.contains("sidebar__update"),
    )!;
  const show = (change: Partial<DesktopUpdateState>) => act(() => push(state(change)));

  // Settings "Check for updates" drives update("check") directly (not setChannel).
  expect(settingsAction().textContent).toBe("Check for updates");
  await act(async () => settingsAction().click());
  expect(bridge.update).toHaveBeenCalledWith("check");
  expect(bridge.setChannel).not.toHaveBeenCalled();

  show({ status: "available" });
  expect(button().getAttribute("aria-label")).toBe("Download update 0.1.397");
  expect(settingsAction().textContent).toBe("Download update");
  await act(async () => button().click());
  expect(bridge.update).toHaveBeenLastCalledWith("stage");

  show({ status: "downloading", downloadPercent: 41 });
  expect(button().getAttribute("aria-label")).toBe("Downloading update… 41%");
  const callsBeforeDownloadingClick = bridge.update.mock.calls.length;
  await act(async () => button().click());
  expect(bridge.update).toHaveBeenCalledTimes(callsBeforeDownloadingClick);
  expect(document.body.textContent).not.toContain("Update downloaded");

  // A restart asked for anywhere, the menu too, leaves nothing to click while it is prepared.
  show({ status: "downloaded", preparing: true });
  expect(button().getAttribute("aria-label")).toBe(
    "Preparing update… Opensteer will close and reopen by itself.",
  );
  expect(settingsAction().disabled).toBe(true);
  await act(async () => button().click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  show({ status: "downloading", downloadPercent: 41, preparing: false });

  // Settings or a collapsed sidebar hides the button while the download finishes.
  await render(false);
  show({ status: "downloaded" });
  await render(true);
  expect(button().getAttribute("aria-label")).toBe("Restart to update 0.1.397");
  expect(settingsAction().textContent).toBe("Restart to update");
  // A popUps, drawn after the app at the end of the document.
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    "Update downloaded. Restart to install it.",
  );
  // Restarting asks first, plainly; Cancel leaves everything as it was.
  const callsBeforeRestart = bridge.update.mock.calls.length;
  await act(async () => button().click());
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  // Restart checks the feed again and can install a newer release.
  expect(dialog()?.textContent).toContain("Install the update and restart Opensteer?");
  expect(dialog()?.textContent).not.toContain("0.1.397");
  expect(dialog()?.textContent).toContain("Finish sign-ins first.");
  expect(dialog()?.textContent).toMatch(/check .*before repeating/i);
  expect(dialog()?.textContent).not.toContain("will pause and continue");
  const dialogButton = (label: string) =>
    [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === label,
    )!;
  await act(async () => dialogButton("Cancel").click());
  expect(dialog()).toBeNull();
  expect(bridge.update).toHaveBeenCalledTimes(callsBeforeRestart);
  await act(async () => button().click());
  await act(async () => dialogButton("Restart").click());
  expect(dialog()).toBeNull();
  expect(bridge.update).toHaveBeenLastCalledWith("install");

  // An update the last restart did not install says so, and retries the same way.
  show({ status: "available", notAppliedVersion: "0.1.397" });
  expect(button().getAttribute("aria-label")).toBe(
    "Update 0.1.397 didn't install. Click to retry.",
  );
  expect(button().classList).toContain("sidebar__update--danger");
  expect(container.textContent).toContain("Update 0.1.397 didn't install. Try again.");
  await act(async () => button().click());
  expect(bridge.update).toHaveBeenLastCalledWith("stage");
  // It says so from launch, before any check and when an offline check fails.
  show({ status: "idle", availableVersion: null, notAppliedVersion: "0.1.397" });
  expect(button().getAttribute("aria-label")).toBe(
    "Update 0.1.397 didn't install. Click to retry.",
  );
  show({ status: "error", failed: "check", availableVersion: null, notAppliedVersion: "0.1.397" });
  expect(button().getAttribute("aria-label")).toBe(
    "Update 0.1.397 didn't install. Click to retry.",
  );
  // Downloaded again, the next step is the usual restart.
  show({ status: "downloaded", notAppliedVersion: "0.1.397" });
  expect(button().getAttribute("aria-label")).toBe("Restart to update 0.1.397");
  // A newer release on offer is just an update.
  show({ status: "available", availableVersion: "0.1.398", notAppliedVersion: "0.1.397" });
  expect(button().getAttribute("aria-label")).toBe("Download update 0.1.398");

  show({ status: "error", failed: "download" });
  expect(button().getAttribute("aria-label")).toBe("Update failed. Try again");
  await act(async () => button().click());
  expect(bridge.update).toHaveBeenLastCalledWith("stage");

  // A failed check is the menu's to report; the sidebar shows nothing for it.
  show({ status: "error", failed: "check", availableVersion: null });
  expect(container.querySelector("button.sidebar__update")).toBeNull();
  show({ status: "ahead", latestVersion: "0.1.390", availableVersion: null });
  expect(container.textContent).toContain("Updates resume after Stable passes it");
  // Ahead is informational in Settings; the sidebar never shows a permanent disabled button.
  expect(container.querySelector("button.sidebar__update")).toBeNull();
  const selector = () =>
    container.querySelector<HTMLInputElement>(
      'input[role="switch"][aria-label="Get Beta updates"]',
    )!;
  await act(async () => {
    selector().click();
  });
  expect(bridge.setChannel).toHaveBeenCalledWith("beta");
  show({ status: "error", failed: "check", availableVersion: null });
  expect(container.textContent).toContain("Couldn't check for updates");
  show({ status: "downloading" });
  expect(selector().disabled).toBe(true);
  // Switching channels remains usable during a background check (main queues it behind the check).
  show({ status: "checking", channel: "beta" });
  expect(selector().disabled).toBe(false);
  await act(async () => {
    selector().click();
  });
  expect(bridge.setChannel).toHaveBeenCalledWith("stable");
  // Downloaded updates are not armed with Squirrel yet, so switching channels stays available.
  show({ status: "downloaded" });
  expect(selector().disabled).toBe(false);
  // Remote reservation disables local actions in both sidebar and settings.
  show({ status: "available", reservedBy: "remote" });
  expect(button().getAttribute("aria-disabled")).toBe("true");
  expect(selector().disabled).toBe(true);
  show({ status: "unavailable", channel: "beta", reservedBy: null });
  expect(selector().disabled).toBe(false);
  expect(selector().checked).toBe(true);
  expect(container.textContent).toContain("Automatic updates unavailable");
  Object.assign(window, { opensteerDesktop: undefined });
  await render(true);
  expect(container.querySelector('[role="switch"]')).toBeNull();
  expect(container.querySelector("button.sidebar__update")).toBeNull();
  act(() => root.unmount());
});
