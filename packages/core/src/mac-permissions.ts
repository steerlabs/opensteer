import { z } from "zod";
import { devicePermissionLabel, type DevicePermissionKey } from "./device-facts.js";

/**
 * The macOS permissions agents can need on a Mac, in the order a person is taken through them.
 *
 * Each belongs to one app in System Settings: Opensteer Computer Use holds the first two,
 * Opensteer itself holds Full Disk Access for files and commands, and Opensteer Apple Data holds
 * the rest. `messages` is that app's own Full Disk Access, which reading Messages takes: it is a
 * separate switch from Opensteer's, so it is a separate permission here. Opensteer's own comes last:
 * macOS offers to quit the app it was for, which would end the rest.
 */
export const macPermissionKeys = [
  "screen-recording",
  "accessibility",
  "messages",
  "contacts",
  "calendars",
  "reminders",
  "automation",
  "full-disk-access",
] as const satisfies readonly DevicePermissionKey[];
export const MacPermissionSchema = z.enum(macPermissionKeys);
export type MacPermission = z.infer<typeof MacPermissionSchema>;

export function isMacPermission(key: DevicePermissionKey): key is MacPermission {
  return MacPermissionSchema.safeParse(key).success;
}

/** What Computer Use takes: a person turns it on as one thing. */
export const computerUseMacPermissions = [
  "screen-recording",
  "accessibility",
] as const satisfies readonly MacPermission[];

/** What a person turns on with a permission, in the words the rest of Opensteer uses for it. */
export function devicePermissionFeature(permission: DevicePermissionKey): string {
  switch (permission) {
    case "screen-recording":
    case "accessibility":
      return "Computer Use";
    case "automation":
      return "Sending messages";
    default:
      return devicePermissionLabel(permission);
  }
}

/**
 * The page of System Settings a permission is on. From 27.3 macOS asks how much an app may reach,
 * and keeps the ones that may control any app on a page of their own.
 */
export function macPermissionPage(permission: MacPermission, asksHowMuch: boolean): string {
  switch (permission) {
    case "accessibility":
      return asksHowMuch ? "System & App Protection Override" : "Accessibility";
    case "messages":
      return "Full Disk Access";
    default:
      return devicePermissionLabel(permission);
  }
}
