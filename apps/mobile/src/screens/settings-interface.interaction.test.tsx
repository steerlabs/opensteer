// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import type { SettingsFormProps } from "./settings-form.types.js";

/*
 * How the escape hatch could fail the person:
 * - a custom interface is active and Settings does not say so, or offers no way back;
 * - "Use standard interface" does not reach the Home's command, or claims success it did not get;
 * - the phone keeps the custom interface after the Home confirmed the standard one, or opens the
 *   standard one on a change the Home never confirmed;
 * - Settings says a build is running that this phone cannot run, or will run when it never will.
 */

vi.mock("react-native", () => ({ Linking: { openURL: vi.fn() }, Platform: { OS: "ios" } }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../theme.js", () => ({ color: new Proxy({}, { get: () => "#000000" }) }));
vi.mock(
  "@expo/ui/jetpack-compose",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).compose,
);
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);

const { GeneralSettingsForm } = await import("./settings-general-form.js");
const { useInterfaceSetting } = await import("./settings-interface.js");
const { registerMobileInterfaceSource } = await import("../platform/home-ui-interface.js");
type Source = import("../platform/home-ui-interface.js").MobileInterfaceSource;
type Build = import("../platform/home-ui-interface.js").MobileInterfaceBuild;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const build: Build = {
  buildId: "uib_5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39",
  compatible: true,
  behind: false,
  updateTaskId: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  author: "Codex",
  runtimeVersions: { ios: "runtime-a", android: "runtime-android" },
};
const runningBuild = {
  isEnabled: true,
  isEmbeddedLaunch: false,
  isEmergencyLaunch: false,
  updateId: "5B0D8A46-2F1E-4C3A-9D7B-0E6F4A2C1B39",
  runtimeVersion: "runtime-a",
};
const runningStock = { ...runningBuild, isEmbeddedLaunch: true, updateId: "embedded" };

/** An attached Home's client: ready to send, as `useScreenAction` asks. */
function hostClient(): HostClient {
  const snapshot = { phase: "ready", network: "online", target: "home", name: "Mac mini" };
  return {
    connection: { getSnapshot: () => snapshot, subscribe: () => () => undefined },
  } as unknown as HostClient;
}

function homeWith(
  active: Build | null,
  options: {
    refuse?: boolean;
    unconfirmed?: "applied" | "not applied";
    /** What the Home holds once the unconfirmed command was sent. */
    heldAfter?: Build;
  } = {},
) {
  let current = active;
  const useStandard = vi.fn(async () => {
    if (options.refuse) throw new Error("The Home refused the change.");
    if (options.heldAfter) current = options.heldAfter;
    if (options.unconfirmed === "not applied") throw new Error("The connection dropped.");
    current = null;
    if (options.unconfirmed === "applied") throw new Error("The connection dropped.");
  });
  const update = vi.fn(async () => {
    if (options.refuse) throw new Error("The Home refused the change.");
    if (current) current = { ...current, updateTaskId: "thr_update" };
  });
  const source: Source = { read: async () => current, useStandard, update };
  const client = hostClient();
  registerMobileInterfaceSource(client, source);
  return { client, useStandard, update };
}

/** This phone opening the standard interface: `MobileClient.useStandardInterface`. */
const openStandard = vi.fn(async () => undefined);
afterEach(() => openStandard.mockClear());

function Settings(props: {
  readonly client: HostClient | null;
  readonly running: Parameters<typeof useInterfaceSetting>[1];
}): ReactNode {
  const setting = useInterfaceSetting(props.client, props.running, openStandard);
  const form: SettingsFormProps = {
    deployment: {
      action: { disabled: false, kind: "switch-deployment", label: "Switch" },
      mark: null,
      status: "Connected",
      title: "Mac mini",
    },
    notificationError: null,
    notifications: null,
    onDeploymentAction: vi.fn(),
    onNotificationAction: vi.fn(),
    onPasswordsAction: vi.fn(),
    onPreferenceChange: vi.fn(),
    passwords: null,
    signIns: null,
    desktopUpdate: null,
    storageError: null,
    interface: setting,
    version: "1.0.0",
  };
  return <GeneralSettingsForm {...form} />;
}

async function render(
  client: HostClient | null,
  running: Parameters<typeof useInterfaceSetting>[1],
): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<Settings client={client} running={running} />));
  await act(async () => undefined);
}

function text(): string {
  return document.body.textContent ?? "";
}

function button(label: string): HTMLButtonElement | null {
  return (
    [...document.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes(label),
    ) ?? null
  );
}

describe("Settings → Interface", () => {
  it("names the custom interface the phone runs and goes back to the standard one", async () => {
    const home = homeWith(build);
    await render(home.client, runningBuild);
    expect(text()).toContain("Interface");
    expect(text()).toContain("Custom");
    expect(text()).toContain("Made by Codex on");
    await act(async () => button("Use standard interface")?.click());
    await act(async () => undefined);
    expect(home.useStandard).toHaveBeenCalledOnce();
    // Confirmed by the Home: this phone opens it now, not at some later launch.
    expect(openStandard).toHaveBeenCalledOnce();
    expect(text()).toContain("Standard");
    expect(text()).toContain("The standard interface opens the next time you open Opensteer.");
    expect(button("Use standard interface")).toBeNull();
  });

  it("asks the person to reopen Opensteer when this phone could not open it now", async () => {
    openStandard.mockRejectedValueOnce(new Error("No update to reload into."));
    const home = homeWith(build);
    await render(home.client, runningBuild);
    await act(async () => button("Use standard interface")?.click());
    await act(async () => undefined);
    expect(openStandard).toHaveBeenCalledOnce();
    // The Home's choice stands: the next launch opens it.
    expect(text()).toContain("Standard");
    expect(text()).toContain("Reopen Opensteer to finish switching to the standard interface.");
    expect(button("Use standard interface")).toBeNull();
  });

  it("offers nothing to undo while the standard interface is active", async () => {
    await render(homeWith(null).client, runningStock);
    expect(text()).toContain("Standard");
    expect(text()).toContain("Opensteer’s own interface.");
    expect(button("Use standard interface")).toBeNull();
  });

  it("says when a new build opens, and when this phone cannot run it at all", async () => {
    await render(homeWith(build).client, runningStock);
    expect(text()).toContain("It opens the next time you open Opensteer.");
    expect(button("Use standard interface")).not.toBeNull();
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();

    await render(
      homeWith({ ...build, runtimeVersions: { ios: "runtime-b", android: "runtime-a" } }).client,
      runningStock,
    );
    expect(text()).toContain("built for another version of this app");
    expect(button("Use standard interface")).not.toBeNull();
  });

  it("keeps the custom interface and says so when the Home refuses the change", async () => {
    const home = homeWith(build, { refuse: true });
    await render(home.client, runningBuild);
    await act(async () => button("Use standard interface")?.click());
    await act(async () => undefined);
    expect(home.useStandard).toHaveBeenCalledOnce();
    expect(openStandard).not.toHaveBeenCalled();
    expect(text()).toContain("Custom");
    expect(text()).not.toContain("The standard interface opens");
    // An error that says nothing about the outcome is not a refusal: unknown stays unknown.
    expect(text()).toContain("Couldn't confirm the standard interface was chosen.");
  });

  it("checks an unconfirmed change against what the Home holds, a build it no longer serves too", async () => {
    // The command never took, and meanwhile the Home stopped serving the build (it was made for
    // an older Home). It is still the Home's choice: not switched.
    const held = homeWith(build, {
      unconfirmed: "not applied",
      heldAfter: { ...build, compatible: false },
    });
    await render(held.client, runningBuild);
    await act(async () => button("Use standard interface")?.click());
    await act(async () => undefined);
    expect(button("Check")).not.toBeNull();
    await act(async () => button("Check")?.click());
    await act(async () => undefined);
    expect(openStandard).not.toHaveBeenCalled();
    expect(text()).not.toContain("the standard interface was chosen.");
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();

    // The command took though its answer was lost: the check confirms it, and the phone opens it.
    const applied = homeWith(build, { unconfirmed: "applied" });
    await render(applied.client, runningBuild);
    await act(async () => button("Use standard interface")?.click());
    await act(async () => undefined);
    expect(openStandard).not.toHaveBeenCalled();
    expect(button("Check")).not.toBeNull();
    await act(async () => button("Check")?.click());
    await act(async () => undefined);
    expect(openStandard).toHaveBeenCalledOnce();
    expect(text()).toContain("Standard");
  });

  it("offers an update for a build made for an earlier Opensteer, and keeps it meanwhile", async () => {
    const home = homeWith({ ...build, behind: true });
    await render(home.client, runningBuild);
    expect(text()).toContain("Custom");
    expect(text()).toContain("It was built for an earlier Opensteer.");
    expect(button("Use standard interface")).not.toBeNull();
    await act(async () => button("Update")?.click());
    await act(async () => undefined);
    expect(home.update).toHaveBeenCalledOnce();
    expect(home.useStandard).not.toHaveBeenCalled();
    expect(openStandard).not.toHaveBeenCalled();
    expect(text()).toContain("Custom");
    expect(text()).toContain("Its update is in your tasks.");
  });

  it("offers an update when this phone's app is another version than the build's", async () => {
    await render(
      homeWith({ ...build, runtimeVersions: { ios: "runtime-b", android: "runtime-a" } }).client,
      runningStock,
    );
    expect(text()).toContain("built for another version of this app");
    expect(button("Update")).not.toBeNull();
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();
    // Up to date with this Home and this app: nothing to update.
    await render(homeWith(build).client, runningBuild);
    expect(button("Update")).toBeNull();
  });

  it("says the standard interface stands in until a build the Home no longer serves is updated", async () => {
    // Not served, though made from the Home's own source (a build from a later Opensteer, say).
    const home = homeWith({ ...build, compatible: false, behind: false });
    await render(home.client, runningStock);
    expect(text()).toContain("Standard");
    expect(text()).toContain(
      "Your interface was built for another Opensteer, so the standard one is shown until it is updated.",
    );
    expect(button("Use standard interface")).toBeNull();
    await act(async () => button("Update")?.click());
    await act(async () => undefined);
    expect(home.update).toHaveBeenCalledOnce();
    expect(text()).toContain("Its update is in your tasks.");
  });

  it("says so when the Home refuses the update", async () => {
    const home = homeWith({ ...build, behind: true }, { refuse: true });
    await render(home.client, runningBuild);
    await act(async () => button("Update")?.click());
    await act(async () => undefined);
    expect(home.update).toHaveBeenCalledOnce();
    expect(text()).not.toContain("Its update is in your tasks.");
    expect(text()).toContain("Couldn't confirm the update started.");
  });

  it("shows no Interface section for a Home that serves no mobile interface", async () => {
    await render(hostClient(), runningStock);
    expect(text()).not.toContain("Interface");
    await render(null, runningStock);
    expect(text()).not.toContain("Interface");
  });
});
