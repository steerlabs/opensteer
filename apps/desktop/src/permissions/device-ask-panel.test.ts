import { createId, DeviceIdSchema } from "@opensteer/core";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { DeviceAskPanel } from "./device-ask-panel.js";

function fakeWindow() {
  const listeners = new Map<string, () => void>();
  let destroyed = false;
  const win = {
    webContents: {
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    },
    setAlwaysOnTop: vi.fn(),
    once: vi.fn((event: string, fn: () => void) => {
      listeners.set(event, fn);
    }),
    loadURL: vi.fn(async () => undefined),
    showInactive: vi.fn(),
    isDestroyed: vi.fn(() => destroyed),
    destroy: vi.fn(() => {
      destroyed = true;
      listeners.get("closed")?.();
    }),
  };
  return win as unknown as BrowserWindow & {
    loadURL: ReturnType<typeof vi.fn>;
    showInactive: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  };
}

describe("DeviceAskPanel", () => {
  it("opens once for incoming asks, opens the exact macOS settings pane, and auto-closes when cleared", async () => {
    const win = fakeWindow();
    const openExternal = vi.fn(async () => undefined);
    const onAsksChanged = vi.fn();
    const panel = new DeviceAskPanel({
      appName: "Opensteer",
      openExternal,
      platform: "darwin",
      screen: {
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      } as never,
      webPreferences: {},
      windowFactory: vi.fn(() => win),
      onAsksChanged,
    });

    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const req1 = createId("request");
    const req2 = createId("request");

    await panel.show({
      requestId: req1,
      homeName: "Cloud Computer",
      title: "Allow Accessibility on Studio Mac",
      needs: [
        {
          kind: "os-permission",
          deviceId,
          deviceName: "Studio Mac",
          permission: "accessibility",
          state: "denied",
          settledOn: "device",
        },
      ],
    });
    expect(win.loadURL).toHaveBeenCalledTimes(1);
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(panel.activeAsks()).toHaveLength(1);

    await panel.show({
      requestId: req2,
      homeName: "Cloud Computer",
      title: "Allow Numbers on Studio Mac",
      needs: [
        {
          kind: "app-approval",
          deviceId,
          deviceName: "Studio Mac",
          appName: "Numbers",
          bundleId: "com.apple.iWork.Numbers",
          settledOn: "device",
        },
      ],
    });
    expect(win.loadURL).toHaveBeenCalledTimes(1);
    expect(panel.activeAsks()).toHaveLength(2);

    await expect(panel.openSystemSettings("screen-recording")).resolves.toBe(true);
    expect(openExternal).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
      { activate: true },
    );

    panel.clear(req1);
    expect(win.destroy).not.toHaveBeenCalled();
    panel.clear(req2);
    expect(win.destroy).toHaveBeenCalledTimes(1);
    expect(panel.activeAsks()).toHaveLength(0);
  });
});
