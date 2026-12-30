import { z } from "zod";
import {
  DeviceFactsSchema,
  DeviceIdSchema,
  DeviceKindSchema,
  DeviceDriverRoleSchema,
  DeviceDriverGenerationSchema,
  PhoneDisplayDefinitionIdSchema,
  RunnerIdSchema,
  sameStringSet,
  type DeviceKind,
} from "@opensteer/core";
import type { RunnerDescriptor } from "./runner.js";
import type { RunnerDevice, RunnerModuleName } from "./runner-identity.js";

/**
 * What a Home's own browser holds, and all it can do there: lend that browser. The grant is the
 * mark. No task, shell, file, app or message goes through a device that has it.
 */
export const homeBrowserGrant: readonly RunnerModuleName[] = ["browser"];

/** The enrollments the Home makes for that browser; the rest of the key names the token. */
export const homeBrowserEnrollmentPrefix = "deployment-own-browser:";

/** Whether this device is only a browser. */
export function lendsOnlyItsBrowser(allowedModules: readonly RunnerModuleName[]): boolean {
  return sameStringSet(allowedModules, homeBrowserGrant);
}

/**
 * What the Home hears of what a device says about itself when it connects. Of one that is only a
 * browser: which one it is, and its browser. Not what computer it would be, what it could do beside
 * that or how that computer is doing, whatever is added to these words later. Its modules are held
 * against its grant before this.
 */
export function heardDescriptor(
  descriptor: RunnerDescriptor,
  allowedModules: readonly RunnerModuleName[],
): RunnerDescriptor {
  if (!lendsOnlyItsBrowser(allowedModules)) return descriptor;
  const { bootId, modules, name, runnerId, runnerKind, runtimeVersion } = descriptor;
  // No passkeys: a request for one opens the person's own passkey window, on this browser's word.
  const { passkeys: _passkeys, ...browser } = modules.browser ?? {};
  return {
    bootId,
    capabilities: [],
    modules: modules.browser ? { browser: browser as typeof modules.browser } : {},
    name,
    runnerId,
    runnerKind,
    runtimeVersion,
  };
}

/**
 * What a device is, from what it reports about itself: the one rule the Home's device list and
 * its inventory both read. The main computer is the Home's; a phone is an iPhone (the Opensteer
 * app), a phone that says it is Opensteer, or an Android phone with the phone grant (never an
 * `agent-phone` any more: screen control is something a phone has, not a device of its own); a
 * computer running the Opensteer app is a computer, one that says it is a server a server. Only
 * what reports nothing recognisable stays unknown.
 */
export function deviceKind(input: {
  readonly main: boolean;
  readonly allowedModules: readonly RunnerModuleName[];
  readonly device: Pick<RunnerDevice, "app" | "form" | "platform"> | null;
}): DeviceKind {
  const device = input.device;
  if (input.main) return "home";
  if (device?.form === "phone") {
    if (device.app === "opensteer" || device.platform === "ios") return "phone";
    return device.platform === "android" &&
      sameStringSet(input.allowedModules, ["browser", "integrations"])
      ? "phone"
      : "unknown";
  }
  return device?.app === "opensteer"
    ? "computer"
    : device?.form === "server"
      ? "server"
      : "unknown";
}

/**
 * A capability a device reports, by an open id ("browser", "apps", "files", "commands", "agents",
 * or a phone feature such as "calendar"). Clients render whatever arrives.
 */
export const DeviceCapabilityIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
export type DeviceCapabilityId = z.infer<typeof DeviceCapabilityIdSchema>;

export const DeviceInitialAccessSchema = z.strictObject({
  /** "Let agents use this device". Omitted reads as off: a new Mac or phone starts off. */
  use: z.boolean().optional(),
  browser: z.boolean(),
  apps: z.boolean(),
  files: z.boolean(),
  /** Run commands. Omitted follows Files. */
  commands: z.boolean().optional(),
  /** Whether tasks run on this computer. Omitted reads as on. */
  agents: z.boolean().optional(),
});
export type DeviceInitialAccess = z.infer<typeof DeviceInitialAccessSchema>;
export const DeviceSessionBindingProofSchema = z.strictObject({
  issuedAt: z.iso.datetime({ offset: true }),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export type DeviceSessionBindingProof = z.infer<typeof DeviceSessionBindingProofSchema>;
export const DevicePreparedIdentitySchema = z.strictObject({
  runnerId: RunnerIdSchema,
  publicKeyPem: z.string().min(1).max(4096),
});
export type DevicePreparedIdentity = z.infer<typeof DevicePreparedIdentitySchema>;

export const RunnerLeaveRequestSchema = z.strictObject({
  deploymentId: z.string().min(1).max(255),
  runnerId: z.string().min(1).max(255),
  ...DeviceSessionBindingProofSchema.shape,
  preparedIdentity: DevicePreparedIdentitySchema.optional(),
});
export type RunnerLeaveRequest = z.infer<typeof RunnerLeaveRequestSchema>;
export const RunnerLeaveResponseSchema = z.object({ outcome: z.literal("removed") });
export type RunnerLeaveResponse = z.infer<typeof RunnerLeaveResponseSchema>;

export const DeviceRefusalContextSchema = z.object({
  machineId: DeviceIdSchema,
  capability: DeviceCapabilityIdSchema,
  /** The Device's display name, for a caller allowed to know the Device. */
  machineName: z.string().min(1).max(200).optional(),
});
export type DeviceRefusalContext = z.infer<typeof DeviceRefusalContextSchema>;

export const DeviceDriverViewSchema = z.object({
  role: DeviceDriverRoleSchema,
  runnerId: RunnerIdSchema,
  runnerName: z.string().min(1).max(120),
  generation: DeviceDriverGenerationSchema,
  attached: z.boolean(),
});
export type DeviceDriverView = z.infer<typeof DeviceDriverViewSchema>;

export const DeviceCapabilityReasonSchema = z.strictObject({
  kind: z.enum([
    "unsupported",
    "not-connected",
    "driver-offline",
    "driver-asleep",
    "driver-stopped",
    "connecting",
    "unreported",
    "driver-update-required",
    "helper-unavailable",
    "setup-required",
    "permission-required",
    "trust-required",
    "developer-mode-required",
    "locked",
    "paused",
    "protected",
    "access-off",
    "approval-required",
    "runtime-failed",
  ]),
});
export type DeviceCapabilityReason = z.infer<typeof DeviceCapabilityReasonSchema>;
export function normalizeDeviceCapabilityReason(value: unknown): DeviceCapabilityReason {
  const result = DeviceCapabilityReasonSchema.safeParse(value);
  return result.success ? result.data : { kind: "runtime-failed" };
}
export const DeviceAvailabilitySchema = z
  .strictObject({
    state: z.enum(["ready", "disabled", "unavailable", "unsupported"]),
    reason: DeviceCapabilityReasonSchema.nullable(),
  })
  .refine(
    (value) => (value.state === "ready") === (value.reason === null),
    "Only ready availability has no reason",
  );
export type DeviceAvailability = z.infer<typeof DeviceAvailabilitySchema>;
const deviceAvailabilityViewShape = {
  state: DeviceAvailabilitySchema.shape.state.catch("unavailable"),
  reason: z
    .unknown()
    .transform((value) => (value === null ? null : normalizeDeviceCapabilityReason(value))),
};
function conservativeAvailability<T extends DeviceAvailability>(value: T): T {
  return value.state === "ready" && value.reason !== null
    ? { ...value, state: "unavailable" }
    : value;
}
export const DeviceAvailabilityViewSchema = z
  .object(deviceAvailabilityViewShape)
  .transform(conservativeAvailability);
export const DeviceCapabilityLevelSchema = z.enum(["read", "read-write"]);
export type DeviceCapabilityLevel = z.infer<typeof DeviceCapabilityLevelSchema>;
const deviceCapabilityEntryShape = {
  id: DeviceCapabilityIdSchema,
  name: z.string().min(1).max(120),
  /** The person allowed it: it is on the device page's Allowed list, with Revoke when revocable. */
  allowed: z.boolean(),
  level: DeviceCapabilityLevelSchema.optional(),
  /** What the device says about it, such as "Limited: only selected photos" or "Write-only". */
  detail: z.string().min(1).max(500).optional(),
  /** Held only by agents with full access (Files and Run commands on the main computer). */
  protected: z.boolean().optional(),
  revocable: z.boolean(),
};
/** One capability a device reports, as the Home sees it now. */
export const DeviceCapabilitySchema = DeviceAvailabilitySchema.safeExtend(
  deviceCapabilityEntryShape,
);
export type DeviceCapability = z.infer<typeof DeviceCapabilitySchema>;
export const DeviceCapabilityViewSchema = z
  .object({
    ...deviceAvailabilityViewShape,
    ...deviceCapabilityEntryShape,
    level: DeviceCapabilityLevelSchema.optional().catch(undefined),
  })
  .transform(conservativeAvailability);
/** What a device reports, in order: a device that does not report something has no entry for it. */
export const DeviceCapabilitiesSchema = z.array(DeviceCapabilityViewSchema).max(128);
export type DeviceCapabilities = z.infer<typeof DeviceCapabilitiesSchema>;

export const PhoneDisplayActionTypeSchema = z.enum([
  "tap",
  "longPress",
  "swipe",
  "drag",
  "type",
  "clear",
  "navigate",
  "launch",
  "scroll",
  "wake",
  "wait",
]);
export type PhoneDisplayActionType = z.infer<typeof PhoneDisplayActionTypeSchema>;
export const PhoneDisplayNavigationIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9._-]*$/u);
export const PhoneDisplayNavigationButtonSchema = z.strictObject({
  id: PhoneDisplayNavigationIdSchema,
  label: z.string().trim().min(1).max(120),
});
export type PhoneDisplayNavigationButton = z.infer<typeof PhoneDisplayNavigationButtonSchema>;
export const PhoneDisplayNavigationButtonViewSchema = z.object(
  PhoneDisplayNavigationButtonSchema.shape,
);
export const PhoneDisplayNavigationButtonsSchema = z
  .array(PhoneDisplayNavigationButtonSchema)
  .max(32)
  .refine(
    (buttons) => new Set(buttons.map(({ id }) => id)).size === buttons.length,
    "Navigation IDs must be unique",
  );
export const PhoneDisplaySetupSchema = z.discriminatedUnion("location", [
  z.object({ location: z.literal("android-usb") }),
  z.object({ location: z.literal("this-device") }),
  z.object({
    location: z.literal("driver-mac"),
    driverRunnerId: RunnerIdSchema,
    driverRunnerName: z.string().min(1).max(120),
  }),
]);
export const PhoneScreenDriverSummarySchema = z.object({
  runnerId: RunnerIdSchema,
  runnerName: z.string().min(1).max(120),
  generation: DeviceDriverGenerationSchema,
  attached: z.boolean(),
  active: z.boolean(),
  online: z.boolean(),
  /** Standby report for this assignment. Absence means the Mac has not reported. */
  standbyPresent: z.boolean().optional(),
  transport: z.enum(["usb", "wifi"]).nullable().optional(),
  availability: DeviceAvailabilityViewSchema.optional(),
});
export type PhoneScreenDriverSummary = z.infer<typeof PhoneScreenDriverSummarySchema>;

export const PhoneDisplayViewSchema = z.object({
  definitionId: PhoneDisplayDefinitionIdSchema,
  driver: DeviceDriverViewSchema.nullable(),
  drivers: z.array(PhoneScreenDriverSummarySchema).max(16).optional(),
  control: DeviceAvailabilityViewSchema,
  view: DeviceAvailabilityViewSchema,
  input: DeviceAvailabilityViewSchema,
  navigationButtons: z
    .array(PhoneDisplayNavigationButtonViewSchema)
    .max(32)
    .refine(
      (buttons) => new Set(buttons.map(({ id }) => id)).size === buttons.length,
      "Navigation IDs must be unique",
    ),
  actions: z.array(PhoneDisplayActionTypeSchema).max(11),
  wake: z.boolean(),
  unlock: z.boolean().optional(),
  lock: z.boolean().nullable(),
  setup: PhoneDisplaySetupSchema,
});
export type PhoneDisplayView = z.infer<typeof PhoneDisplayViewSchema>;
export const DeviceViewSchema = z.object({
  id: DeviceIdSchema,
  kind: DeviceKindSchema,
  name: z.string().min(1).max(120),
  selfRunnerId: RunnerIdSchema.nullable(),
  drivers: z
    .array(DeviceDriverViewSchema)
    .max(2)
    .refine(
      (drivers) => new Set(drivers.map(({ role }) => role)).size === drivers.length,
      "A Device has one driver slot per role",
    ),
  capabilities: DeviceCapabilitiesSchema,
  facts: DeviceFactsSchema.nullable().optional(),
  phoneDisplay: PhoneDisplayViewSchema.nullable(),
});
export type DeviceView = z.infer<typeof DeviceViewSchema>;

export const DeviceTargetRefusalContextSchema = DeviceRefusalContextSchema.extend({
  machineId: DeviceIdSchema,
});
export type DeviceTargetRefusalContext = z.infer<typeof DeviceTargetRefusalContextSchema>;
