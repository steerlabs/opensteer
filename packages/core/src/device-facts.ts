import { z } from "zod";
import { DeviceIdSchema, type DeviceId } from "./devices.js";

const IsoTimestampSchema = z.iso.datetime({ offset: true });

export const devicePermissionKeys = [
  "accessibility",
  "screen-recording",
  "full-disk-access",
  "automation",
  "calendars",
  "contacts",
  "reminders",
  "photos",
  "location",
  "notifications",
  "android-accessibility",
  "battery-exemption",
] as const;

export const DevicePermissionKeySchema = z.enum(devicePermissionKeys);
export type DevicePermissionKey = z.infer<typeof DevicePermissionKeySchema>;

export const DevicePermissionStateSchema = z.enum([
  "granted",
  /** On for part of it, as iOS offers: the photos or contacts the person picked. */
  "limited",
  /** On for adding and never reading, as iOS offers for Calendar. */
  "write-only",
  "requestable",
  "denied",
  "needs_restart",
  "stale",
  "unknown",
]);
export type DevicePermissionState = z.infer<typeof DevicePermissionStateSchema>;

export const DevicePermissionsMapSchema = z.object({
  accessibility: DevicePermissionStateSchema.optional(),
  "screen-recording": DevicePermissionStateSchema.optional(),
  "full-disk-access": DevicePermissionStateSchema.optional(),
  automation: DevicePermissionStateSchema.optional(),
  calendars: DevicePermissionStateSchema.optional(),
  contacts: DevicePermissionStateSchema.optional(),
  reminders: DevicePermissionStateSchema.optional(),
  photos: DevicePermissionStateSchema.optional(),
  location: DevicePermissionStateSchema.optional(),
  notifications: DevicePermissionStateSchema.optional(),
  "android-accessibility": DevicePermissionStateSchema.optional(),
  "battery-exemption": DevicePermissionStateSchema.optional(),
});
export type DevicePermissionsMap = z.infer<typeof DevicePermissionsMapSchema>;

/**
 * What a plugin that is a Mac app can need of macOS, in the order a person is taken through it.
 * Each app has its own: Full Disk Access for Opensteer Messages is a switch of its own, and never
 * Opensteer's.
 */
export const macPluginPermissionKeys = [
  "full-disk-access",
  "contacts",
  "calendars",
  "reminders",
  "automation",
] as const satisfies readonly DevicePermissionKey[];
export const MacPluginPermissionSchema = z.enum(macPluginPermissionKeys);
export type MacPluginPermission = z.infer<typeof MacPluginPermissionSchema>;
export const MacPluginPermissionsSchema = z.partialRecord(
  MacPluginPermissionSchema,
  DevicePermissionStateSchema,
);
export type MacPluginPermissions = z.infer<typeof MacPluginPermissionsSchema>;

/** The plugin a permission is for, as macOS lists its app. */
export const MacPluginAppSchema = z.object({
  bundleId: z.string().min(1).max(255),
  name: z.string().min(1).max(120),
});
export type MacPluginApp = z.infer<typeof MacPluginAppSchema>;

export const DevicePowerStateSchema = z.enum(["awake", "asleep"]);
export type DevicePowerState = z.infer<typeof DevicePowerStateSchema>;

/**
 * Last-known facts reported by a device itself (signed over its authenticated Runner
 * connection, persisted on the Home so phone and web clients stay truthful while the
 * device is asleep or offline).
 */
export const DeviceFactsSchema = z.object({
  permissions: DevicePermissionsMapSchema.default({}),
  /** What macOS allows each plugin that is a Mac app of its own, by its bundle identifier. */
  plugins: z.record(z.string().min(1).max(255), MacPluginPermissionsSchema).optional(),
  power: DevicePowerStateSchema.optional(),
  asleepSince: IsoTimestampSchema.nullable().optional(),
  runtimeVersion: z.string().min(1).max(120).nullable().optional(),
  passwordsAvailable: z.boolean().nullable().optional(),
  reportedAt: IsoTimestampSchema.nullable().optional(),
});
export type DeviceFacts = z.infer<typeof DeviceFactsSchema>;

export const emptyDeviceFacts: DeviceFacts = Object.freeze({
  permissions: Object.freeze({}),
});

/** True when a device has actually reported at least one fact beyond the empty default. */
export function hasReportedDeviceFacts(facts: DeviceFacts | null | undefined): boolean {
  if (!facts) return false;
  if (facts.reportedAt) return true;
  if (facts.power !== undefined || facts.asleepSince || facts.runtimeVersion) return true;
  if (facts.passwordsAvailable !== undefined && facts.passwordsAvailable !== null) return true;
  if (Object.keys(facts.plugins ?? {}).length > 0) return true;
  return Object.values(facts.permissions ?? {}).some((value) => value !== undefined);
}

/** Whether commands and files on a Mac reach what macOS protects; null where it has not said. */
export function fullDiskAccessOf(facts: DeviceFacts | null | undefined): boolean | null {
  const state = facts?.permissions["full-disk-access"];
  return state === undefined || state === "unknown" ? null : state === "granted";
}

/** Whether a system has said it keeps something off. What it allows in part is on. */
export function permissionIsOff(state: DevicePermissionState | undefined): boolean {
  return !["granted", "limited", "write-only", "unknown", undefined].includes(state);
}

/**
 * Which of these the device has said its system keeps off. One it can't answer for isn't off.
 */
export function devicePermissionsOff<Key extends DevicePermissionKey>(
  permissions: DevicePermissionsMap | null | undefined,
  wanted: readonly Key[],
): readonly Key[] {
  return wanted.filter((permission) => permissionIsOff(permissions?.[permission]));
}

/** One thing only a person can do, on the device itself, before work there goes on. */
export const DeviceNeedSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("os-permission"),
    deviceId: DeviceIdSchema,
    deviceName: z.string().min(1).max(120),
    permission: DevicePermissionKeySchema,
    /** The plugin whose own app needs it; absent when Opensteer itself does. */
    plugin: MacPluginAppSchema.optional(),
    state: DevicePermissionStateSchema,
    settledOn: z.literal("device"),
  }),
  z.object({
    kind: z.literal("awake"),
    deviceId: DeviceIdSchema,
    deviceName: z.string().min(1).max(120),
    settledOn: z.literal("device"),
  }),
  z.object({
    kind: z.literal("update"),
    deviceId: DeviceIdSchema,
    deviceName: z.string().min(1).max(120),
    minVersion: z.string().min(1).max(64).optional(),
    settledOn: z.literal("device"),
  }),
]);
export type DeviceNeed = z.infer<typeof DeviceNeedSchema>;
type OsPermissionNeed = Extract<DeviceNeed, { kind: "os-permission" }>;

export function osPermissionNeed(
  device: Pick<OsPermissionNeed, "deviceId" | "deviceName">,
  permission: DevicePermissionKey,
  state: DevicePermissionState,
  plugin?: MacPluginApp,
): OsPermissionNeed {
  return {
    kind: "os-permission",
    ...device,
    ...(plugin ? { plugin } : {}),
    permission,
    state,
    settledOn: "device",
  };
}

export function mergeDeviceFacts(
  previous: DeviceFacts | null | undefined,
  incoming: Partial<DeviceFacts>,
): DeviceFacts {
  const base = previous ?? emptyDeviceFacts;
  const permissions: DevicePermissionsMap = {
    ...base.permissions,
    ...incoming.permissions,
  };
  const plugins = { ...base.plugins };
  for (const [bundleId, said] of Object.entries(incoming.plugins ?? {}))
    plugins[bundleId] = { ...plugins[bundleId], ...said };
  return {
    ...base,
    ...incoming,
    permissions,
    ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
    reportedAt: incoming.reportedAt ?? base.reportedAt ?? null,
  };
}

export function deviceFactsChanged(
  previous: DeviceFacts | null | undefined,
  next: DeviceFacts,
): boolean {
  if (!previous) return true;
  const normalize = (facts: DeviceFacts) => {
    const { reportedAt: _ignored, ...rest } = facts;
    const sorted = <Value>(map: Readonly<Record<string, Value>> | undefined) =>
      Object.entries(map ?? {})
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify({
      ...rest,
      permissions: sorted(rest.permissions),
      plugins: sorted(rest.plugins).map(([bundleId, said]) => [bundleId, sorted(said)]),
    });
  };
  return normalize(previous) !== normalize(next);
}

export interface DeviceNeedEvaluationState {
  readonly deviceId: DeviceId;
  readonly online: boolean;
  readonly asleep: boolean;
  readonly facts: DeviceFacts | null;
  readonly runtimeVersion?: string | null;
  readonly updateRequired?: boolean;
}

/**
 * Single authoritative check for whether a recorded `DeviceNeed` is now satisfied by
 * the Home's persisted state and the device's signed facts.
 */
export function isDeviceNeedMet(need: DeviceNeed, state: DeviceNeedEvaluationState): boolean {
  if (need.deviceId !== state.deviceId) return false;
  switch (need.kind) {
    case "awake":
      return state.online && !state.asleep;
    case "os-permission": {
      // Limited is an answer too: iOS shares the photos or contacts the person picked.
      if (!need.plugin)
        return ["granted", "limited"].includes(
          state.facts?.permissions[need.permission] ?? "unknown",
        );
      const held = MacPluginPermissionSchema.safeParse(need.permission);
      return (
        held.success && state.facts?.plugins?.[need.plugin.bundleId]?.[held.data] === "granted"
      );
    }
    case "update": {
      if (!state.online) return false;
      if (!need.minVersion) return state.updateRequired === false;
      const actual = state.runtimeVersion ?? state.facts?.runtimeVersion ?? null;
      return actual !== null && compareSemver(actual, need.minVersion) >= 0;
    }
  }
}

export function areAllDeviceNeedsMet(
  needs: readonly DeviceNeed[],
  state: DeviceNeedEvaluationState,
): boolean {
  return needs.length > 0 && needs.every((need) => isDeviceNeedMet(need, state));
}

/** Deterministic coalescing key for a set of unmet needs on one device. */
export function deviceNeedsKey(needs: readonly DeviceNeed[]): string {
  return needs
    .map((need) => {
      switch (need.kind) {
        case "awake":
          return `awake:${need.deviceId}`;
        case "os-permission":
          return `os:${need.deviceId}:${need.permission}${need.plugin ? `:${need.plugin.bundleId}` : ""}`;
        case "update":
          return `update:${need.deviceId}:${need.minVersion ?? ""}`;
      }
    })
    .sort()
    .join("|");
}

export function devicePermissionLabel(permission: DevicePermissionKey): string {
  switch (permission) {
    case "accessibility":
      return "Accessibility";
    case "screen-recording":
      return "Screen Recording";
    case "full-disk-access":
      return "Full Disk Access";
    case "automation":
      return "Automation";
    case "calendars":
      return "Calendar";
    case "contacts":
      return "Contacts";
    case "reminders":
      return "Reminders";
    case "photos":
      return "Photos";
    case "location":
      return "Location";
    case "notifications":
      return "Notifications";
    case "android-accessibility":
      return "Accessibility";
    case "battery-exemption":
      return "Background activity";
  }
}

function compareSemver(left: string, right: string): number {
  const parse = (value: string) =>
    value
      .replace(/^v/i, "")
      .split("-")[0]!
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
