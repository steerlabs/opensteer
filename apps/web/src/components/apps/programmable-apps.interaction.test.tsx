// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { AppId, UiSurfaceBinding } from "@opensteer/core";
import { AppsPage } from "./apps-page.js";
import { isSafeModeSearch, SurfaceFrame } from "./surface-frame.js";

const harness = vi.hoisted(() => ({ client: null as unknown as HostClient }));
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient | undefined;

afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  globalThis.sessionStorage?.clear();
});

function clickButton(container: ParentNode, label: string) {
  const buttons = [...container.querySelectorAll("button")];
  const target = buttons.find(
    (btn) => btn.textContent?.trim() === label || btn.getAttribute("aria-label")?.trim() === label,
  );
  if (!target) {
    throw new Error(
      `Button "${label}" not found. Available: ${buttons.map((b) => b.textContent?.trim() || b.getAttribute("aria-label")).join(", ")}`,
    );
  }
  act(() => {
    target.click();
  });
}

describe("Web programmable apps & UI surfaces", () => {
  it("supports API access approval with honest consent copy, static version rollback, and Home/Sidebar surface binding", async () => {
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    harness.client = client;
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);

    await act(async () =>
      root!.render(
        <MemoryRouter>
          <AppsPage />
        </MemoryRouter>,
      ),
    );

    await vi.waitFor(() => {
      expect(node.textContent).toContain("LinkedIn Room");
    });

    // Open LinkedIn Room controls dialog from its menu
    clickButton(node, "LinkedIn Room options");
    clickButton(document.body, "Customize");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Opensteer API access");
      expect(document.body.textContent).toContain("v2 · Current");
      expect(document.body.textContent).toContain("v1");
    });

    // Grant Read access -> honest consent copy appears
    clickButton(document.body, "Read");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Data it reads may leave the app.");
    });

    // Bind to Home screen -> switches to Active now & Reset to default
    clickButton(document.body, "Use as Home");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Active now");
      expect(document.body.textContent).toContain("Reset to default");
    });

    // Reset Home surface back to default
    clickButton(document.body, "Reset to default");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Use as Home");
    });

    // Roll back to v1 -> stale-approval banner appears
    clickButton(document.body, "Roll back");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("v1 · Current");
      expect(document.body.textContent).toContain("Version 1 needs approval");
    });
  });

  it("renders SurfaceFrame with 1-click Reset and falls back automatically when an isolated origin is unavailable", async () => {
    expect(isSafeModeSearch("?safe-mode=1")).toBe(true);
    expect(isSafeModeSearch("")).toBe(true);
    expect(isSafeModeSearch("?safe-mode=0")).toBe(false);
    expect(isSafeModeSearch("?foo=1")).toBe(false);

    const appId = "app_10000000-0000-4000-8000-000000000005" as AppId;
    const binding: UiSurfaceBinding = {
      slot: "home",
      appId,
      appName: "LinkedIn Room",
      updatedAt: "2026-12-03T12:00:00.000Z",
    };

    // 1. Live isolated origin renders SurfaceFrame with Default Home reset button
    const onReset = vi.fn(async () => true);
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);

    await act(async () =>
      root!.render(
        <MemoryRouter>
          <SurfaceFrame
            binding={binding}
            fallback={<div>Default Opensteer Home</div>}
            hostClient={client!}
            onReset={onReset}
            resetPending={false}
            slot="home"
          />
        </MemoryRouter>,
      ),
    );

    await vi.waitFor(() => {
      expect(node.querySelector("iframe")).not.toBeNull();
      expect(node.textContent).toContain("LinkedIn Room");
    });
    clickButton(node, "Reset Home to default Opensteer UI");
    expect(onReset).toHaveBeenCalledTimes(1);

    // 2. Non-isolated token URL without mockBridge falls back automatically to default UI
    const tokenOnlyClient = {
      ...client,
      subscribe: client.subscribe.bind(client),
      getSnapshot: client.getSnapshot.bind(client),
      handleAppBridgeMock: undefined,
      viewApp: vi.fn(async () => ({
        title: "LinkedIn Room",
        url: "http://127.0.0.1:4310/v1/apps/app_10000000-0000-4000-8000-000000000005/dark/token/",
      })),
    } as unknown as HostClient;

    await act(async () =>
      root!.render(
        <MemoryRouter>
          <SurfaceFrame
            binding={binding}
            fallback={<div>Default Opensteer Home</div>}
            hostClient={tokenOnlyClient}
            onReset={onReset}
            resetPending={false}
            slot="home"
          />
        </MemoryRouter>,
      ),
    );

    await vi.waitFor(() => {
      expect(node.textContent).toContain("Default Opensteer Home");
      expect(node.textContent).toContain("needs an isolated app origin");
    });
  });
});
