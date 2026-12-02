// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DesktopTelemetryBridge, DesktopTelemetryState } from "@opensteer/protocol/desktop";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopTelemetryGroup, SetupTelemetryControl } from "./desktop-telemetry.js";

function createMockTelemetryBridge(
  initial: DesktopTelemetryState,
  options: { readonly failSetEnabled?: boolean } = {},
) {
  let state = initial;
  const listeners = new Set<(next: DesktopTelemetryState) => void>();
  const setEnabled = vi.fn(async (enabled: boolean) => {
    if (options.failSetEnabled) throw new Error("write failed");
    state = {
      ...state,
      enabled: state.available && state.envDisabledBy === null && enabled,
      preferenceEnabled: enabled,
      noticeAcknowledged: true,
    };
    for (const listener of listeners) listener(state);
    return state;
  });
  const acknowledgeNotice = vi.fn(async () => {
    state = { ...state, noticeAcknowledged: true };
    for (const listener of listeners) listener(state);
    return state;
  });
  const record = vi.fn(async () => undefined);
  const bridge: DesktopTelemetryBridge = {
    get: vi.fn(async () => state),
    setEnabled,
    acknowledgeNotice,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    record,
  };
  return {
    bridge,
    emit(next: DesktopTelemetryState) {
      state = next;
      for (const listener of listeners) listener(next);
    },
    record,
    setEnabled,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

async function renderNode(node: React.ReactNode): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<StrictMode>{node}</StrictMode>);
  });
  return container;
}

describe("DesktopTelemetryGroup and SetupTelemetryControl", () => {
  it("renders nothing when telemetry is unavailable (source/dev/non-Mac)", async () => {
    const mock = createMockTelemetryBridge({
      available: false,
      enabled: false,
      envDisabledBy: null,
      preferenceEnabled: true,
      noticeAcknowledged: true,
    });
    const host = await renderNode(
      <>
        <DesktopTelemetryGroup bridge={mock.bridge} />
        <SetupTelemetryControl bridge={mock.bridge} />
      </>,
    );
    expect(host.textContent).toBe("");
  });

  it("surfaces Settings → General → Privacy toggle and persists opt-out", async () => {
    const mock = createMockTelemetryBridge({
      available: true,
      enabled: true,
      envDisabledBy: null,
      preferenceEnabled: true,
      noticeAcknowledged: true,
    });
    const host = await renderNode(<DesktopTelemetryGroup bridge={mock.bridge} />);
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.checked).toBe(true);
    expect(host.textContent).toContain("Share anonymous usage and crash counts");
    expect(host.querySelector('a[href$="docs/telemetry.md"]')).not.toBeNull();

    await act(async () => {
      toggle?.click();
    });
    expect(mock.setEnabled).toHaveBeenCalledWith(false);
    expect(toggle?.checked).toBe(false);
  });

  it("surfaces onboarding Step 1 privacy switch and reflects environment variable overrides", async () => {
    const mock = createMockTelemetryBridge({
      available: true,
      enabled: false,
      envDisabledBy: "DO_NOT_TRACK",
      preferenceEnabled: true,
      noticeAcknowledged: false,
    });
    const host = await renderNode(<SetupTelemetryControl bridge={mock.bridge} />);
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.checked).toBe(false);
    expect(toggle?.disabled).toBe(true);
    expect(host.textContent).toContain("Turned off by DO_NOT_TRACK.");
  });

  it("shows an inline error when saving the telemetry toggle fails", async () => {
    const mock = createMockTelemetryBridge(
      {
        available: true,
        enabled: true,
        envDisabledBy: null,
        preferenceEnabled: true,
        noticeAcknowledged: true,
      },
      { failSetEnabled: true },
    );
    const host = await renderNode(<DesktopTelemetryGroup bridge={mock.bridge} />);
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"]');
    await act(async () => {
      toggle?.click();
    });
    expect(host.textContent).toContain("Couldn’t change telemetry. Try again.");
    expect(toggle?.checked).toBe(true);
  });
});
