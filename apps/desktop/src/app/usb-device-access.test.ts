import { EventEmitter } from "node:events";
import type { Session, USBDevice, WebFrameMain } from "electron";
import { describe, expect, it, vi } from "vitest";
import { DesktopUsbDeviceAccess } from "./usb-device-access.js";

describe("DesktopUsbDeviceAccess", () => {
  it("admits USB selection only from Opensteer's own UI origin, never a Home's own UI", () => {
    const usb = new DesktopUsbDeviceAccess();
    const session = Object.assign(new EventEmitter(), {
      setDevicePermissionHandler: vi.fn(),
    });
    const detach = usb.attach(session as unknown as Session);
    const device = {
      deviceId: "dev-1",
      productId: 1,
      vendorId: 2,
      serialNumber: "SN1",
    } as USBDevice;

    try {
      const homeCallback = vi.fn();
      session.emit(
        "select-usb-device",
        { preventDefault: vi.fn() },
        {
          deviceList: [device],
          frame: {
            parent: null,
            url: "app://home-ui-00000000-0000-4000-8000-00000000000a/settings/devices",
            send: vi.fn(),
          } as unknown as WebFrameMain,
        },
        homeCallback,
      );
      expect(homeCallback).toHaveBeenCalledExactlyOnceWith();
      expect(usb.isGranted({ ...device, serialNumber: "SN1" })).toBe(false);

      const stockCallback = vi.fn();
      session.emit(
        "select-usb-device",
        { preventDefault: vi.fn() },
        {
          deviceList: [device],
          frame: {
            parent: null,
            url: "app://opensteer/settings/devices",
            send: vi.fn(),
          } as unknown as WebFrameMain,
        },
        stockCallback,
      );
      expect(stockCallback).toHaveBeenCalledExactlyOnceWith("dev-1");
      expect(usb.isGranted({ ...device, serialNumber: "SN1" })).toBe(true);
    } finally {
      detach();
    }
  });
});
