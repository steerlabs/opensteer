import { expect, it } from "vitest";
import { devicePermissionKeys } from "./device-facts.js";
import { isMacPermission, macPermissionKeys, macPermissionPage } from "./mac-permissions.js";

it("tells what a Mac turns on from what only a phone has", () => {
  expect(devicePermissionKeys.filter(isMacPermission).toSorted()).toEqual(
    [...macPermissionKeys].toSorted(),
  );
  expect(isMacPermission("location")).toBe(false);
  expect(isMacPermission("android-accessibility")).toBe(false);
});

it("sends the person to the page of System Settings their macOS keeps a permission on", () => {
  expect(macPermissionPage("full-disk-access", false)).toBe("Full Disk Access");
  expect(macPermissionPage("accessibility", false)).toBe("Accessibility");
  expect(macPermissionPage("accessibility", true)).toBe("System & App Protection Override");
  expect(macPermissionPage("screen-recording", true)).toBe("Screen Recording");
});
