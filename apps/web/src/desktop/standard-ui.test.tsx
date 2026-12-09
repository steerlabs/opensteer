// @vitest-environment happy-dom

import {
  DeploymentAccessSnapshotSchema,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// The page as the Home's own UI (`app://home-ui`) sees it.
vi.mock("./desktop-bridge.js", async (original) => ({
  ...(await original<typeof import("./desktop-bridge.js")>()),
  desktopHomeUi: true,
}));

const { offeringStandardUi, onStandardUiOffer } = await import("./desktop-bridge.js");
const { DesktopApp } = await import("./desktop-app.js");
const { StandardUiOffer } = await import("./standard-ui.js");
const { ToastProvider } = await import("../components/toast.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const refusal = () =>
  new Error(
    "Error invoking remote method 'opensteer.desktop.access.sign-in': system-ui-required: Opensteer's own UI does this, not a custom UI.",
  );

function activation(isActive: boolean) {
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive, hasBeenActive: isActive },
  });
}

afterEach(() => {
  activation(true);
  document.body.replaceChildren();
});

describe("a bridge refusal in the Home's own UI", () => {
  it("offers Standard Opensteer at this place for what the person asked, and still rejects", async () => {
    window.history.replaceState(null, "", "/settings/passwords?tab=1#top");
    const offers: string[] = [];
    const stop = onStandardUiOffer((path) => offers.push(path));
    const raw = {
      signIn: vi.fn(async () => Promise.reject(refusal())),
      relaunchApp: vi.fn(() => {
        throw refusal();
      }),
      getDeploymentAccessSnapshot: vi.fn(async () => Promise.reject(new Error("unreadable"))),
      updates: { update: vi.fn(async (_mode: string) => Promise.reject(refusal())) },
      onDeploymentAccessSnapshotChanged: vi.fn((_listener: () => void) => () => undefined),
    };
    const bridge = offeringStandardUi(raw);
    try {
      activation(true);
      await expect(bridge.signIn()).rejects.toThrow(/system-ui-required/u);
      expect(() => bridge.relaunchApp()).toThrow(/system-ui-required/u);
      await expect(bridge.updates.update("stage")).rejects.toThrow(/system-ui-required/u);
      // Another failure is the caller's own, as before.
      await expect(bridge.getDeploymentAccessSnapshot()).rejects.toThrow("unreadable");
      expect(offers).toEqual([
        "/settings/passwords?tab=1#top",
        "/settings/passwords?tab=1#top",
        "/settings/passwords?tab=1#top",
      ]);
      // A refusal of a read no person asked for offers nothing.
      activation(false);
      await expect(bridge.signIn()).rejects.toThrow(/system-ui-required/u);
      expect(offers).toHaveLength(3);
      // Everything else passes through unchanged.
      expect(typeof bridge.onDeploymentAccessSnapshotChanged(() => undefined)).toBe("function");
      expect(raw.onDeploymentAccessSnapshotChanged).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("shows the offer, whose action opens Standard Opensteer at that place", async () => {
    const openStandardUi = vi.fn(async () => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <ToastProvider>
          <StandardUiOffer bridge={{ openStandardUi }} />
        </ToastProvider>,
      ),
    );
    activation(true);
    window.history.replaceState(null, "", "/settings/account");
    await offeringStandardUi({ signOut: async () => Promise.reject(refusal()) })
      .signOut()
      .catch(() => undefined);
    await act(async () => undefined);
    expect(container.ownerDocument.body.textContent).toContain("Standard Opensteer does this.");
    const action = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Open in Standard Opensteer",
    )!;
    await act(async () => action.click());
    expect(openStandardUi).toHaveBeenCalledExactlyOnceWith("/settings/account");
    await act(async () => root.unmount());
  });
});

describe("Opensteer's own screens in the Home's own UI", () => {
  it("offers places and sign-in in Standard Opensteer instead of showing them", async () => {
    window.history.replaceState(null, "", "/");
    const access = DeploymentAccessSnapshotSchema.parse({
      account: { available: true, status: "signed-out" },
      deployments: [],
      personalAccountLink: {
        account: null,
        deploymentId: null,
        displayName: null,
        status: "unavailable",
        unlinkStep: null,
      },
      personalSetup: null,
      revision: 1,
      selectedDeploymentId: null,
    });
    const bridge = {
      getDeploymentAccessSnapshot: async () => access,
      onDeploymentAccessSnapshotChanged: () => () => undefined,
      onHostWebSocketEvent: () => () => undefined,
      onNotificationActivated: () => () => undefined,
      onLocalExecutionStatusChanged: () => () => undefined,
      getLocalExecutionStatus: async () => {
        throw new Error("No local execution in this test.");
      },
      openStandardUi: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(<DesktopApp bridge={bridge as unknown as OpensteerDesktopBridge} />),
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain("This is part of Standard Opensteer"),
    );
    expect(container.textContent).not.toContain("Welcome to Opensteer");
    const open = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("Open in Standard Opensteer"),
    )!;
    await act(async () => open.click());
    expect(bridge.openStandardUi).toHaveBeenCalledExactlyOnceWith("/");
    expect(bridge.signIn).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});
