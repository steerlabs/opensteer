import { z } from "zod";
import {
  desktopAppSigner,
  desktopAppKey,
  parseDesktopAppKey,
  type DesktopAppIdentity,
} from "./computer-app.js";
import type { DevicePermissionKey } from "./device-facts.js";
import { DeviceIdSchema, type DeviceId } from "./devices.js";

/** What a phone has of its own, in the order it is shown. An Android phone has its screen. */
export const deviceFeatures = [
  "screen",
  "photos",
  "location",
  "calendar",
  "contacts",
  "reminders",
] as const;
export const DeviceFeatureSchema = z.enum(deviceFeatures);
export type DeviceFeature = z.infer<typeof DeviceFeatureSchema>;
/** What a phone's own system must allow for each. No system switch governs the screen. */
export const deviceFeaturePermission = {
  screen: null,
  photos: "photos",
  location: "location",
  calendar: "calendars",
  contacts: "contacts",
  reminders: "reminders",
} as const satisfies Record<DeviceFeature, DevicePermissionKey | null>;

/** A pattern and a check, not a custom type: agents' tools publish this as JSON Schema. */
const AppThingSchema = z
  .templateLiteral(["app:", z.string().min(1)])
  .refine((key) => !key.includes("\0") && parseDesktopAppKey(key.slice(4)) !== null);
export const DeviceThingSchema = z.union([DeviceFeatureSchema, AppThingSchema]);
export type DeviceThing = z.infer<typeof DeviceThingSchema>;
export function deviceThingKey(app: DesktopAppIdentity): DeviceThing {
  return `app:${desktopAppKey(app)}`;
}

export type DeviceThingId = string & { readonly __brand: "DeviceThingId" };
export function deviceThingId(deviceId: DeviceId, thing: DeviceThing): DeviceThingId {
  return `${deviceId}/${thing}` as DeviceThingId;
}
export function parseDeviceThingId(id: string) {
  const separator = id.indexOf("/");
  if (separator < 1) return null;
  const device = DeviceIdSchema.safeParse(id.slice(0, separator));
  const thing = DeviceThingSchema.safeParse(id.slice(separator + 1));
  return device.success && thing.success ? { deviceId: device.data, thing: thing.data } : null;
}
export const DeviceThingIdSchema = z
  .string()
  .refine((id) => !!parseDeviceThingId(id))
  .transform((id) => id as DeviceThingId);

/** Display names may change between launches. A different signer must never inherit a grant. */
export function sameGrantedApp(left: DesktopAppIdentity | null, right: DesktopAppIdentity | null) {
  if (!left || !right) return left === right;
  return (
    desktopAppKey(left) === desktopAppKey(right) &&
    desktopAppSigner(left) === desktopAppSigner(right)
  );
}
