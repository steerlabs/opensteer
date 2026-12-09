import { EventEmitter } from "node:events";
import type { Session, USBDevice, WebFrameMain } from "electron";
import { describe, expect, it, vi } from "vitest";
import { DesktopUsbDeviceAccess } from "./usb-device-access.js";

describe("DesktopUsbDeviceAccess", () => {
  const served = "app://home-ui-00000000-0000-4000-8000-00000000000a";
  const other = "app://home-ui-00000000-0000-4000-8000-00000000000b";
  const device = {
    deviceId: "dev-1",
    productId: 1,
    vendorId: 2,
    serialNumber: "SN1",
  } as USBDevice;
  const attached = (admitted: () => string | null) => {
    const usb = new DesktopUsbDeviceAccess((origin) => origin === admitted());
    const session = Object.assign(new EventEmitter(), {
      setDevicePermissionHandler: vi.fn(),
    });
    const detach = usb.attach(session as unknown as Session);
    const select = (frame: { readonly parent: unknown; readonly url: string }) => {
      const callback = vi.fn();
      session.emit(
        "select-usb-device",
        { preventDefault: vi.fn() },
        { deviceList: [device], frame: { ...frame, send: vi.fn() } as unknown as WebFrameMain },
        callback,
      );
      return callback;
    };
    const permits = (origin: string) =>
      session.setDevicePermissionHandler.mock.calls[0]![0]({
        deviceType: "usb",
        origin,
        device,
      }) as boolean;
    return { usb, detach, select, permits };
  };

  it("admits USB selection from the window's UI: Opensteer's own, or the Home's own it shows", () => {
    for (const origin of ["app://opensteer", served]) {
      const { usb, detach, select, permits } = attached(() => served);
      try {
        expect(usb.permitsRequest(origin)).toBe(true);
        expect(permits(origin)).toBe(false);
        expect(select({ parent: null, url: `${origin}/settings/devices` })).toHaveBeenCalledWith(
          "dev-1",
        );
        expect(usb.isGranted({ ...device, serialNumber: "SN1" })).toBe(true);
        expect(permits(origin)).toBe(true);
      } finally {
        detach();
      }
    }
  });

  it("refuses a Home's own UI the window does not show, a framed page and any other origin", () => {
    let admitted: string | null = served;
    const { usb, detach, select, permits } = attached(() => admitted);
    try {
      for (const frame of [
        { parent: null, url: `${other}/settings/devices` },
        { parent: null, url: "https://evil.test/" },
        { parent: {}, url: `${served}/settings/devices` },
      ]) {
        expect(select(frame)).toHaveBeenCalledExactlyOnceWith();
        expect(usb.isGranted({ ...device, serialNumber: "SN1" })).toBe(false);
      }
      expect(usb.permitsRequest(other)).toBe(false);
      expect(usb.permitsRequest("https://evil.test")).toBe(false);

      // A build that stops being the one served loses the device with everything else.
      select({ parent: null, url: `${served}/settings/devices` });
      expect(permits(served)).toBe(true);
      admitted = null;
      expect(usb.permitsRequest(served)).toBe(false);
      expect(permits(served)).toBe(false);
      expect(select({ parent: null, url: `${served}/settings/devices` })).toHaveBeenCalledWith();
    } finally {
      detach();
    }
  });
});
