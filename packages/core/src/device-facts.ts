import { z } from "zod";
import { DeviceIdSchema, type DeviceId } from "./devices.js";

const IsoTimestampSchema = z.iso.datetime({ offset: true });

export const devicePermissionKeys = [
  "accessibility",
  "screen-recording",
  "full-disk-access",
  "messages",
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
  messages: DevicePermissionStateSchema.optional(),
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

export const DevicePowerStateSchema = z.enum(["awake", "asleep"]);
export type DevicePowerState = z.infer<typeof DevicePowerStateSchema>;

/**
 * Last-known facts reported by a device itself (signed over its authenticated Runner
 * connection, persisted on the Home so phone and web clients stay truthful while the
 * device is asleep or offline).
 */
export const DeviceFactsSchema = z.object({
  permissions: DevicePermissionsMapSchema.default({}),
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
  return Object.values(facts.permissions ?? {}).some((value) => value !== undefined);
}

/** Whether commands and files on a Mac reach what macOS protects; null where it has not said. */
export function fullDiskAccessOf(facts: DeviceFacts | null | undefined): boolean | null {
  const state = facts?.permissions["full-disk-access"];
  return state === undefined || state === "unknown" ? null : state === "granted";
}

/**
 * Which of these the device has said its system keeps off. One it can't answer for yet, such as a
 * Mac's sending messages while Messages is closed, isn't off.
 */
export function devicePermissionsOff<Key extends DevicePermissionKey>(
  permissions: DevicePermissionsMap | null | undefined,
  wanted: readonly Key[],
): readonly Key[] {
  return wanted.filter((permission) => {
    const state = permissions?.[permission] ?? "unknown";
    return state !== "granted" && state !== "unknown";
  });
}

/** A policy-backed capability a device reports, by its open id ("browser", "files", "commands", …). */
export const DeviceCapabilitySwitchSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
export type DeviceCapabilitySwitch = z.infer<typeof DeviceCapabilitySwitchSchema>;

/**
 * One concrete unmet requirement on a device, carrying where it must be satisfied:
 * either from any signed-in owner client (`any-client`) or physically on that device (`device`).
 */
export const DeviceNeedSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("switch"),
    deviceId: DeviceIdSchema,
    deviceName: z.string().min(1).max(120),
    capability: DeviceCapabilitySwitchSchema,
    settledOn: z.literal("any-client"),
  }),
  z.object({
    kind: z.literal("app-approval"),
    deviceId: DeviceIdSchema,
    deviceName: z.string().min(1).max(120),
    appName: z.string().min(1).max(160),
    bundleId: z.string().min(1).max(255).nullable().default(null),
    /**
     * A Windows or Linux app's opaque `desktopAppKey`, which has no bundle id; absent for a Mac
     * app, which `bundleId` names exactly as before.
     */
    appKey: z.string().min(1).max(1_100).optional(),
    definitionId: z.string().min(1).max(120).optional(),
    offerAlwaysAllow: z.boolean().optional(),
    settledOn: z.literal("device"),
  }),
  z.object({
    kind: z.literal("os-permission"),
    deviceId: DeviceIdSchema,
    deviceName: z.string().min(1).max(120),
    // Read it with `needPermission`: released apps know Messages' own switch only as the Full Disk
    // Access it is, so `messages` beside it says which of the two it is.
    permission: DevicePermissionKeySchema.exclude(["messages"]),
    messages: z.literal(true).optional(),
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
): OsPermissionNeed {
  return {
    kind: "os-permission",
    ...device,
    ...(permission === "messages"
      ? { permission: "full-disk-access" as const, messages: true as const }
      : { permission }),
    state,
    settledOn: "device",
  };
}

/** The permission a need waits for. */
export function needPermission(
  need: Pick<OsPermissionNeed, "messages" | "permission">,
): DevicePermissionKey {
  return need.messages ? "messages" : need.permission;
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
  return {
    ...base,
    ...incoming,
    permissions,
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
    const sortedPermissions = Object.fromEntries(
      Object.entries(rest.permissions ?? {})
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    return JSON.stringify({
      ...rest,
      permissions: sortedPermissions,
    });
  };
  return normalize(previous) !== normalize(next);
}

export interface DeviceNeedEvaluationState {
  readonly deviceId: DeviceId;
  readonly online: boolean;
  readonly asleep: boolean;
  /** What agents may use there now, by capability id: off while the device's master switch is. */
  readonly switches: Readonly<Record<string, boolean>>;
  readonly facts: DeviceFacts | null;
  readonly appApprovalMode?: "ask" | "automatic" | null;
  readonly approvedBundleIds?: ReadonlySet<string>;
  readonly pausedBundleIds?: ReadonlySet<string>;
  /** Approved Windows and Linux apps by their opaque `desktopAppKey`. */
  readonly approvedAppKeys?: ReadonlySet<string>;
  readonly approvedDefinitionIds?: ReadonlySet<string>;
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
    case "switch":
      return state.switches[need.capability] === true;
    case "os-permission":
      return state.facts?.permissions[needPermission(need)] === "granted";
    case "app-approval":
      if (
        need.bundleId &&
        state.appApprovalMode === "automatic" &&
        (!need.definitionId || need.definitionId === "macos-app")
      )
        return !state.pausedBundleIds?.has(need.bundleId.toLowerCase());
      if (need.definitionId && state.approvedDefinitionIds?.has(need.definitionId)) return true;
      if (need.bundleId && state.approvedBundleIds?.has(need.bundleId.toLowerCase())) return true;
      if (need.appKey && state.approvedAppKeys?.has(need.appKey)) return true;
      return false;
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
        case "switch":
          return `switch:${need.deviceId}:${need.capability}`;
        case "os-permission":
          return `os:${need.deviceId}:${needPermission(need)}`;
        case "app-approval":
          return `app:${need.deviceId}:${(need.bundleId ?? need.appKey ?? need.definitionId ?? need.appName).toLowerCase()}`;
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
    case "messages":
      return "Messages";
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
