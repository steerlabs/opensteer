// @vitest-environment happy-dom

import type { DesktopUpdates } from "@opensteer/client/settings";
import type { DesktopUpdateState, DesktopUpdatesBridge } from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppUpdateProvider } from "../../app-update.js";
import { ShellContext } from "../../app-shell.js";
import { DesktopUpdateButton, DesktopUpdateFeedback } from "../../desktop-update-button.js";
import { PopUpProvider } from "../../pop-up.js";
import { DesktopUpdatesRow } from "./desktop-updates.js";
import { RemoteDesktopUpdateSection } from "./remote-desktop-update.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const state: DesktopUpdateState = {
  status: "available",
  currentVersion: "1.0.0",
  availableVersion: "1.1.0",
  latestVersion: "1.1.0",
  channel: "stable",
  failed: null,
  downloadPercent: null,
};
const machines = [
  { id: "other", kind: "computer", name: "Air", status: "online", runtimeVersion: "1.1.0" },
  { id: "main", kind: "home", name: "Studio Mac", status: "online", runtimeVersion: "1.0.0" },
  { id: "phone", kind: "phone", name: "Pixel", device: { platform: "android" } },
  { id: "new", kind: "computer", name: "Pending", status: "pending" },
];

async function mount(local?: DesktopUpdateState) {
  const request = vi.fn<DesktopUpdates["request"]>(async ({ idempotencyKey, intent }) => ({
    id: idempotencyKey,
    intent,
    state: "pending",
    fromVersion: state.currentVersion,
    targetVersion: state.availableVersion,
    incarnationId: null,
    detail: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }));
  const remote: DesktopUpdates = {
    request,
    status: vi.fn(),
    subscribeWhileVisible(listener) {
      listener({ supported: true, state, operation: null, revision: "host:1" });
      return () => undefined;
    },
  };
  let push!: (change: DesktopUpdateState) => void;
  const updates = {
    get: async () => local ?? state,
    onChanged: (listener) => {
      push = listener;
      return () => undefined;
    },
    update: vi.fn(async () => local ?? state),
    setChannel: vi.fn(async () => local ?? state),
  } satisfies DesktopUpdatesBridge;
  const main = !!local && !local.follows;
  const shell = {
    snapshot: { machines },
    desktopDeployment: { name: "Studio Mac", onThisComputer: main },
    deploymentAccess: null,
    hostClient: { desktopUpdates: remote },
  } as unknown as ShellContext;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root.render(
      <ShellContext value={shell}>
        {local ? (
          <AppUpdateProvider bridge={{ updates, openExternalUrl: vi.fn() }}>
            <PopUpProvider>
              <DesktopUpdateFeedback bridge={updates} />
              <DesktopUpdateButton />
              <DesktopUpdatesRow mainComputer={main} />
            </PopUpProvider>
          </AppUpdateProvider>
        ) : (
          <RemoteDesktopUpdateSection
            view={{
              deployment: null,
              kind: "personal",
              machineOwner: true,
              name: "Studio Mac",
              facts: { desktop: false, onThisComputer: false, remote: true },
            }}
          />
        )}
      </ShellContext>,
    ),
  );
  return { request, updates, node, push };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (label: string, parent: HTMLElement = document.body) =>
  [...parent.querySelectorAll("button")].find((candidate) => candidate.textContent === label)!;

describe("account updates in General", () => {
  it("previews every device, restores focus on cancel and sends just the main request", async () => {
    const { request } = await mount();
    const opener = button("Update to 1.1.0");
    opener.focus();
    await act(async () => opener.click());
    expect(dialog().textContent).toContain("Update all your devices?");
    expect(dialog().textContent).toContain("Opensteer 1.1.0");
    expect(
      [...dialog().querySelectorAll("li")].map((row) => [
        row.querySelector(".card__row-title")?.textContent,
        row.querySelector(".card__row-detail")?.textContent,
      ]),
    ).toEqual([
      ["Studio Mac", "Updates now and restarts. Agents there pause and pick up after."],
      ["Air", "Up to date"],
      ["Pixel", "Updates from Google Play"],
    ]);
    expect(document.activeElement).toBe(button("Cancel"));
    await act(async () => button("Cancel").click());
    expect(document.activeElement).toBe(opener);
    expect(request).not.toHaveBeenCalled();
    await act(async () => opener.click());
    await act(async () => button("Update", dialog()).click());
    expect(dialog()).toBeNull();
    expect(request).toHaveBeenCalledExactlyOnceWith({
      intent: { action: "update" },
      idempotencyKey: expect.any(String),
    });
  });

  it("confirms the account-wide choice before requesting a change on the main computer", async () => {
    const { request } = await mount();
    await act(async () => button("Switch to Beta").click());
    expect(dialog().textContent).toContain("Switch all your computers to Beta?");
    expect(dialog().textContent).toContain("Studio Mac switches first");
    expect(request).not.toHaveBeenCalled();
    await act(async () => button("Switch to Beta", dialog()).click());
    expect(request).toHaveBeenCalledExactlyOnceWith({
      intent: { action: "channel", channel: "beta" },
      idempotencyKey: expect.any(String),
    });
  });

  it("shows the account-wide switch and a compact list of other devices on the main computer", async () => {
    const { node } = await mount({ ...state, status: "downloaded" });
    expect(node.querySelector('[role="switch"]')).not.toBeNull();
    expect(node.textContent).toContain("This choice applies to all your computers.");
    await act(async () => button("Restart to update").click());
    expect(dialog().textContent).toContain("Air");
    expect(dialog().textContent).toContain("Pixel");
    expect(dialog().textContent).not.toContain("Studio Mac");
    expect(dialog().textContent).not.toContain("Pending");
  });

  const follows = {
    name: "Studio Mac",
    relation: "behind",
    version: "1.1.0",
    reachable: true,
  } as const;
  it("leaves the download and channel to the main computer on a follower", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { node, push } = await mount({ ...state, follows });
    expect(node.querySelector('[role="switch"]')).toBeNull();
    expect(node.textContent).toContain("Getting 1.1.0 to match Studio Mac…");
    expect(node.textContent).toContain("Off · Set on Studio Mac for all your computers");
    expect(node.textContent).not.toContain("Download update");
    act(() => push({ ...state, follows, status: "downloading", downloadPercent: 25 }));
    act(() => push({ ...state, follows, status: "downloaded" }));
    expect(document.body.textContent).not.toContain("Restart to install it.");
    expect(node.textContent).toContain("Installs when you're not using Opensteer.");
  });

  it("lets a follower retry a missed installation without changing its channel", async () => {
    const { updates } = await mount({ ...state, follows, notAppliedVersion: "1.1.0" });
    await act(async () => button("Try again").click());
    expect(updates.update).toHaveBeenCalledExactlyOnceWith("stage");
    expect(updates.setChannel).not.toHaveBeenCalled();
  });

  it("lets a follower restart early without implying it will update other devices", async () => {
    const { updates, node } = await mount({
      ...state,
      status: "downloaded",
      channel: "beta",
      follows,
    });
    expect(node.textContent).toContain("On · Set on Studio Mac for all your computers");
    await act(async () => button("Restart now").click());
    expect(dialog().querySelector("li")).toBeNull();
    expect(updates.update).not.toHaveBeenCalled();
    await act(async () => button("Restart").click());
    expect(updates.update).toHaveBeenCalledExactlyOnceWith("install");
  });
});
