// @vitest-environment happy-dom

import { DeploymentIdSchema, RunnerIdSchema } from "@opensteer/core";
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
const { FinishSetupBar } = await import("../components/devices/set-up-this-mac.js");
const { useThisDeviceLifecycle } = await import("../components/devices/this-device.js");
const { readMacosGrants } = await import("../components/devices/macos-permission-rows.js");
const { subscribeUpdateDownloaded } = await import("./update-store.js");
const { MockHostClient } = await import("@opensteer/client/mock");
const { useHostSnapshot } = await import("@opensteer/client/react");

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

  it("keeps a healthy enrolled secondary Mac silent in Home UI and routes bind-failed recovery to Standard Opensteer", async () => {
    const deploymentId = DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-00000000000a");
    const runnerId = RunnerIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");
    localStorage.setItem(`opensteer.device-setup-deferred.v1:${deploymentId}`, "bind");
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    const openStandardUi = vi.fn(async () => undefined);
    const retryDeviceConnection = vi.fn(async () => Promise.reject(refusal()));
    const computerUsePermissionsGet = vi.fn(async () => Promise.reject(refusal()));
    const checkFullDiskAccess = vi.fn(async () => Promise.reject(refusal()));
    const rawBridge = {
      openStandardUi,
      retryDeviceConnection,
      computerUsePermissionsGet,
      checkFullDiskAccess,
    } as unknown as OpensteerDesktopBridge;
    const bridge = offeringStandardUi(rawBridge);
    const deployment = {
      access: "connect" as const,
      activeOrigin: "https://home.opensteer.invalid",
      canonicalOrigin: "http://127.0.0.1:43127",
      id: deploymentId,
      kind: "personal" as const,
      lastUsedAt: "2026-12-09T17:00:00.000Z",
      name: "Tim’s MacBook Pro",
      onThisComputer: false,
      routes: [
        { kind: "direct" as const, origin: "https://home.opensteer.invalid", selected: true },
      ],
    };

    function Probe({ sessionState }: { readonly sessionState: "ready" | "bind-failed" }) {
      const { snapshot } = useHostSnapshot(host, () => false);
      const device = useThisDeviceLifecycle({
        bridge,
        deployment,
        hostClient: host,
        hostingRunnerId: null,
        localStatus: {
          available: true,
          computerName: "MacBook Pro (2)",
          deploymentId,
          membership: {
            enrolled: true,
            generation: 1,
            runnerId,
            sessionState,
            ...(sessionState === "bind-failed" ? { sessionDetail: "Host unreachable" } : {}),
            state: "active",
          },
          platform: "macos",
          runner: {
            detail: "Connected.",
            enrolled: true,
            environmentId: null,
            runnerId,
            state: "running",
          },
          schemaVersion: 5,
        },
        onLocalStatus: () => undefined,
        snapshot,
      });
      return device ? <FinishSetupBar bridge={bridge} device={device} /> : null;
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ToastProvider>
            <StandardUiOffer bridge={bridge} />
            <Probe sessionState="ready" />
          </ToastProvider>,
        ),
      );
      expect(container.textContent).not.toContain("This Mac couldn’t confirm your sign-in");
      expect(container.textContent).not.toContain("Standard Opensteer does this.");
      expect(localStorage.getItem(`opensteer.device-setup-deferred.v1:${deploymentId}`)).toBeNull();
      expect(retryDeviceConnection).not.toHaveBeenCalled();

      // When main actually reports bind-failed, the bar opens Standard Opensteer directly without calling refused IPCs.
      await act(async () =>
        root.render(
          <ToastProvider>
            <StandardUiOffer bridge={bridge} />
            <Probe sessionState="bind-failed" />
          </ToastProvider>,
        ),
      );
      expect(container.textContent).toContain("This Mac couldn’t confirm your sign-in");
      const openButton = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Open in Standard Opensteer",
      )!;
      expect(openButton).toBeDefined();
      await act(async () => openButton.click());
      expect(openStandardUi).toHaveBeenCalledOnce();
      expect(retryDeviceConnection).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Standard Opensteer does this.");

      // macOS grants read returns null (unknown) in Home UI rather than firing refused system IPCs.
      expect(await readMacosGrants(bridge)).toBeNull();
      expect(computerUsePermissionsGet).not.toHaveBeenCalled();
      expect(checkFullDiskAccess).not.toHaveBeenCalled();

      // Update subscriptions skip system reads in Home UI even when an explicit bridge is passed.
      const updatesGet = vi.fn(async () => Promise.reject(refusal()));
      const updatesOnChanged = vi.fn(() => () => undefined);
      const stopUpdates = subscribeUpdateDownloaded(() => undefined, {
        get: updatesGet,
        onChanged: updatesOnChanged,
      } as unknown as NonNullable<OpensteerDesktopBridge["updates"]>);
      stopUpdates();
      expect(updatesGet).not.toHaveBeenCalled();
      expect(updatesOnChanged).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.dispose();
      localStorage.clear();
    }
  });
});
