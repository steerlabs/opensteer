// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import { MockHostClient, mockPhoneLayout } from "@opensteer/client/mock";
import type { SettingsFormProps } from "./settings-form.types.js";

/*
 * How the way back could fail the person:
 * - a phone layout is active and Settings does not say so, or offers no way back;
 * - "Use standard interface" does not reach the Home's command, or Settings keeps showing the
 *   layout after the Home confirmed the standard interface;
 * - a layout this phone does not draw (a version the Home or this app does not read) is shown as
 *   the standard interface with no reason and no way to leave it;
 * - a change made elsewhere (another phone, the web, a Disconnect) shows only after a relaunch.
 */

// Settings rows draw their glyphs as Material Symbols on Android.
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native", () => ({ Linking: { openURL: vi.fn() }, Platform: { OS: "ios" } }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: () => void) => fn(),
}));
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

/** A mock Home holding the sample phone layout, or the standard interface, signed in and ready. */
async function home(layout: boolean): Promise<MockHostClient> {
  const host = new MockHostClient({
    latencyMs: 0,
    ...(layout ? { phoneLayout: "elsewhere" } : {}),
  });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  return host;
}

type ReviewGoal = Parameters<typeof useInterfaceSetting>[1];
function Settings(props: {
  readonly client: HostClient | null;
  readonly goal: ReviewGoal;
}): ReactNode {
  const setting = useInterfaceSetting(props.client, props.goal);
  const form: SettingsFormProps = {
    deployment: {
      mark: null,
      status: "Connected",
      title: "Mac mini",
    },
    notificationError: null,
    notifications: null,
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

async function render(client: HostClient | null, goal?: ReviewGoal): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<Settings client={client} goal={goal} />));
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

/** What `ui.get` says for mobile, with the layout replaced, as a Home of another version would. */
function answering(host: MockHostClient, change: (mobile: Record<string, unknown>) => void) {
  const read = host.rpc["ui.get"];
  Object.defineProperty(host.rpc, "ui.get", {
    value: async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      if (result.ok) change(result.data.platforms.mobile as unknown as Record<string, unknown>);
      return result;
    },
    configurable: true,
  });
}

describe("Settings → Interface", () => {
  it("names the active layout and goes back to the standard interface through the Home", async () => {
    const host = await home(true);
    const dispatch = vi.spyOn(host, "dispatch");
    await render(host);
    await vi.waitFor(() => expect(text()).toContain("Custom"));
    expect(text()).toContain("One of your plugins draws the sidebar.");
    await act(async () => button("Use standard interface")?.click());
    expect(dispatch).not.toHaveBeenCalled();
    expect(text()).toContain("all your connected phones");
    expect(text()).toContain("Desktop and web stay the same.");
    await act(async () => button("Use Standard on all phones")?.click());
    await vi.waitFor(() => expect(text()).toContain("Opensteer’s own interface."));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "ui.activate", platform: "mobile", buildId: null }),
    );
    expect(button("Use standard interface")).toBeNull();
  });

  it("keeps the recovery command compatible with a Home from before review", async () => {
    const host = await home(true);
    answering(host, (mobile) => {
      delete mobile["supportsReview"];
    });
    const dispatch = vi.spyOn(host, "dispatch");
    await render(host);
    await vi.waitFor(() => expect(button("Use standard interface")).not.toBeNull());
    await act(async () => button("Use standard interface")!.click());
    await act(async () => button("Use Standard on all phones")!.click());
    await vi.waitFor(() => expect(text()).toContain("Opensteer’s own interface."));
    expect(dispatch).toHaveBeenCalledWith({
      type: "ui.activate",
      platform: "mobile",
      buildId: null,
      idempotencyKey: expect.any(String),
    });
  });

  it("reviews a staged sidebar, cancels, then applies it only to this Home’s phones", async () => {
    const host = await home(false);
    const draft = host.phoneInterface.publish(mockPhoneLayout);
    host.phoneInterface.activate(null);
    answering(host, (mobile) => {
      if (!mobile["active"])
        mobile["builds"] = [
          { ...draft, draft: true, review: { replaces: null, sidebar: mockPhoneLayout.sidebar } },
        ];
    });
    const dispatch = vi.spyOn(host, "dispatch");
    await render(host);
    await vi.waitFor(() => expect(button("Review phone sidebar")).not.toBeNull());
    await act(async () => button("Review phone sidebar")!.click());
    expect(text()).toContain(mockPhoneLayout.sidebar.plugin);
    expect(text()).toContain("Includes custom screens");
    await act(async () => button("Cancel")!.click());
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button("Review phone sidebar")!.click());
    await act(async () => button("Enable & use sidebar")!.click());
    await vi.waitFor(() => expect(text()).toContain("One of your plugins"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        platform: "mobile",
        expectedActiveBuildId: null,
        buildId: draft.buildId,
      }),
    );
    expect(button("Enable & use sidebar")).toBeNull();
  });

  it("binds an agent's review to the requested sidebar even when another one is listed first", async () => {
    const host = await home(false);
    const draft = host.phoneInterface.publish(mockPhoneLayout);
    host.phoneInterface.activate(null);
    answering(host, (mobile) => {
      if (!mobile["active"])
        mobile["builds"] = [
          { ...draft, buildId: "uib_00000000-0000-4000-8000-000000000001" },
          { ...draft, draft: true, review: { replaces: null, sidebar: mockPhoneLayout.sidebar } },
        ];
    });
    const dispatch = vi.spyOn(host, "dispatch");
    const goal = {
      type: "ui.activate",
      platform: "mobile",
      expectedActiveBuildId: null,
      buildId: draft.buildId,
    } as const;
    await render(host, goal);
    await vi.waitFor(() => expect(button("Review interface")).not.toBeNull());
    await act(async () => button("Review interface")!.click());
    expect(text()).toContain(mockPhoneLayout.sidebar.plugin);
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button("Enable & use sidebar")!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining(goal));
    await vi.waitFor(() => expect(text()).toContain("One of your plugins draws the sidebar."));
    expect(text()).not.toContain("Interface unavailable");
    expect(button("Review interface")).toBeNull();
  });

  it("shows a retry if the request cannot check the current sidebar", async () => {
    const host = await home(false);
    const draft = host.phoneInterface.publish(mockPhoneLayout);
    let first = true;
    answering(host, () => {
      if (first) {
        first = false;
        throw new Error("Offline");
      }
    });
    await render(host, {
      type: "ui.activate",
      platform: "mobile",
      buildId: draft.buildId,
      expectedActiveBuildId: null,
    });
    await vi.waitFor(() => expect(button("Try again")).not.toBeNull());
    await act(async () => button("Try again")!.click());
    await vi.waitFor(() => expect(text()).toContain("One of your plugins draws the sidebar."));
  });

  it("offers nothing to undo while the standard interface is active", async () => {
    await render(await home(false));
    await vi.waitFor(() => expect(text()).toContain("Opensteer’s own interface."));
    expect(button("Use standard interface")).toBeNull();
  });

  it("follows a change made elsewhere without a relaunch", async () => {
    const host = await home(false);
    await render(host);
    await vi.waitFor(() => expect(text()).toContain("Opensteer’s own interface."));
    // Another device publishes a layout; the Home's settings move, and this phone reads them.
    await act(async () => void host.phoneInterface.publish(mockPhoneLayout));
    await vi.waitFor(() => expect(text()).toContain("One of your plugins draws the sidebar."));
  });

  it("says why a chosen layout is not drawn, and still offers the way back", async () => {
    const newer = await home(true);
    answering(newer, (mobile) => {
      mobile["layout"] = { version: 3, sidebar: {} };
    });
    await render(newer);
    await vi.waitFor(() => expect(text()).toContain("needs a newer version of this app"));
    expect(button("Use standard interface")).not.toBeNull();
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();

    const unread = await home(true);
    answering(unread, (mobile) => {
      delete mobile["layout"];
      (mobile["active"] as Record<string, unknown>)["compatible"] = false;
    });
    await render(unread);
    await vi.waitFor(() =>
      expect(text()).toContain("This Opensteer doesn’t read its layout’s version"),
    );
    expect(button("Use standard interface")).not.toBeNull();
  });

  it("shows no section before a Home is open", async () => {
    await render(null);
    expect(text()).not.toContain("Interface");
  });
});
