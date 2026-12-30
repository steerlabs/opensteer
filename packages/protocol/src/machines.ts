import {
  DeviceFactsSchema,
  DeviceIdSchema,
  DeviceKindSchema,
  EnvironmentIdSchema,
  IsoDateTimeSchema,
  RunnerIdSchema,
} from "@opensteer/core";
import { DeviceViewSchema } from "./devices.js";
import { MachineComputerUseSchema } from "./computer-use.js";
import { z } from "zod";
import {
  ComputerAppOperationStatusSchema,
  ComputerAppStatusEntrySchema,
  computerAppMaxStatusEntries,
} from "./computer-apps.js";
import {
  DesktopCapabilitySummaryViewSchema,
  PhysicalInputSeatLeaseViewSchema,
} from "./computer-use-desktop.js";

import {
  LiveMachineFactsSchema,
  RunnerMachinePowerSchema,
  RunnerModuleReadinessSchema,
} from "./runner.js";
import {
  RunnerDeviceFormSchema,
  RunnerDeviceSchema,
  RunnerDevicePlatformSchema,
  RunnerModuleNameSchema,
} from "./runner-identity.js";
import {
  MachineAccessPolicyViewSchema,
  ShellSessionSummarySchema,
  machineAccessMaxActiveSessions,
} from "./shell.js";

/**
 * What one module of a computer can do for this Deployment right now.
 *
 * Readiness is separate from the machine's `status` on purpose: a connected
 * computer whose browser died is online with an unavailable browser module,
 * and routing must be able to tell those apart.
 */
export const MachineModuleSummarySchema = z.object({
  checkedAt: z.string().nullable(),
  detail: z.string().nullable(),
  readiness: RunnerModuleReadinessSchema,
});
export type MachineModuleSummary = z.infer<typeof MachineModuleSummarySchema>;

export const MachineAppStatusSchema = z.object({
  ...ComputerAppStatusEntrySchema.shape,
  desktopSession: ComputerAppStatusEntrySchema.shape.desktopSession.catch(undefined),
  inputSeat: PhysicalInputSeatLeaseViewSchema.optional().catch(undefined),
  desktopCapabilities: DesktopCapabilitySummaryViewSchema.optional().catch(undefined),
  // Host responses are forward tolerant at every reachable object. A newer
  // Host may add operation facts without making an older app reject the
  // entire machines list.
  operations: z
    .array(
      z.object({
        ...ComputerAppOperationStatusSchema.shape,
        access: ComputerAppOperationStatusSchema.shape.access.catch(undefined),
        remedyCode: ComputerAppOperationStatusSchema.shape.remedyCode.catch(undefined),
      }),
    )
    .max(64),
});
export type MachineAppStatus = z.infer<typeof MachineAppStatusSchema>;

const MachineDevicePlatformViewSchema = RunnerDevicePlatformSchema;

// Presentation fallback applies only to unfamiliar strings. Validate both
// fields before dropping a device so malformed fields still fail.
export const MachineDeviceSchema = z
  .object({
    app: RunnerDeviceSchema.shape.app,
    form: z
      .string()
      .nullable()
      .transform((form) => {
        const parsed = RunnerDeviceFormSchema.safeParse(form);
        return parsed.success ? parsed.data : null;
      }),
    platform: z.string(),
  })
  .transform((device) => {
    const platform = MachineDevicePlatformViewSchema.safeParse(device.platform);
    return platform.success ? { ...device, platform: platform.data } : null;
  });
export type MachineDevice = z.infer<typeof MachineDeviceSchema>;

export const MachineKindSchema = DeviceKindSchema;
export type MachineKind = z.infer<typeof MachineKindSchema>;

export const WorkspaceReturnSchema = z.object({
  reason: z.enum(["checking", "restarting", "updating", "starting", "waking"]),
  expectedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /** A short interruption need not appear in the message box. */
  quiet: z.literal(true).optional(),
});
export type WorkspaceReturn = z.infer<typeof WorkspaceReturnSchema>;

/** The message box, task header and agent see the same estimate. */
export function workspaceReturnLabel(notice: WorkspaceReturn): string {
  if (notice.quiet) return "";
  switch (notice.reason) {
    case "checking":
      return "Checking…";
    case "waking":
      // Once the first estimate is over, all that is known is how long it may take at most.
      return notice.expectedAt === notice.expiresAt
        ? "Still waking, can take 5 min"
        : "Waking, usually under a minute";
    case "starting":
      return "Starting, about 2 min";
    case "updating":
      return "Updating, about 2 min";
    case "restarting":
      return "Restarting, about 2 min";
  }
}

export const MachineSummarySchema = z.object({
  selfRunnerId: DeviceViewSchema.shape.selfRunnerId.optional(),
  drivers: DeviceViewSchema.shape.drivers.optional(),
  capabilities: DeviceViewSchema.shape.capabilities.optional(),
  phoneDisplay: DeviceViewSchema.shape.phoneDisplay.optional(),
  kind: z
    .string()
    .transform((kind) => MachineKindSchema.safeParse(kind).data ?? "unknown")
    .optional(),
  apps: z.array(MachineAppStatusSchema).max(computerAppMaxStatusEntries).nullable().default(null),
  /**
   * What this computer permits callers on other computers, and who is using it
   * right now. Null for everyone but a management viewer: reach is never
   * disclosed beyond a person's own ability to connect.
   */
  access: z
    .object({
      activeSessions: z.array(ShellSessionSummarySchema).max(machineAccessMaxActiveSessions),
      /**
       * Whether `reach: "owner"` means anybody on this computer.
       *
       * A Deployment-owned machine usually has no effective owner, so "My
       * agents" would name nobody and the authoritative write refuses it. The
       * Personal main computer is the exception — the Deployment owns it, and
       * the person who established the Deployment is its effective owner — so
       * this is a fact only the server can state, not one the editor can infer
       * from ownership.
       */
      ownerReachAvailable: z.boolean(),
      /** What agents may do by default while they may use it: Full access or Ask first. */
      preset: z.enum(["allow", "ask"]),
      policy: MachineAccessPolicyViewSchema,
      /** The one `access.set` checks a change of this device against, as a string. */
      revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .nullable(),
  /**
   * What this Mac says about computer use, and the session running on it.
   *
   * Null for everyone but the owner, exactly as `apps` is: which apps a person
   * let agents operate, and what one is doing in them right now, is their own
   * business and not a fact about the computer anyone managing it may read.
   */
  computerUse: MachineComputerUseSchema.nullable().default(null),
  detail: z.string().nullable(),
  /**
   * What the computer says it is — its shape and platform — from its last
   * signed hello. Null until it has said, and for an older Runner.
   */
  device: MachineDeviceSchema.nullable().default(null),
  /** Last-known signed facts reported by this device (persisted across sleep/offline). */
  facts: DeviceFactsSchema.nullable().optional(),
  /** Correlates a pending addition with the computer that redeems it. */
  enrollmentId: z.string().min(1).max(256).nullable(),
  expiresAt: z.string().nullable(),
  /**
   * Whether macOS lets agents open everything on this computer that its
   * account can — Messages, Mail, Safari data, Desktop, Documents, Downloads.
   * The machine's own word, announced by its Runner and refreshed whenever the
   * grant changes. Null for every computer that has no such gate: Linux, a
   * pending row, a machine that does not advertise `shell`. A Host older than
   * this field omits it, and an app that outpaces its Host still lists the
   * computer rather than refusing the whole machines list.
   */
  fullDiskAccess: z.boolean().nullable().default(null),
  /** The RunnerId once enrolled; the enrollment id while the row is pending. */
  id: z.string().min(1).max(255),
  /**
   * When this computer's Runner reported that it was going to sleep, while it
   * remains disconnected and within the Home's asleep window. Additive so
   * older clients ignore it and read `status: "offline"`.
   */
  asleepSince: z.string().nullable().optional(),
  /**
   * When the person stopped agents on this computer from the computer itself,
   * while that holds: online or not, nothing new starts on it until they
   * resume. Additive, so older clients ignore it and read `status` alone.
   */
  agentsStoppedSince: z.string().nullable().optional(),
  lastSeenAt: z.string().nullable(),
  /**
   * The Opensteer build this computer runs, as its current connection said
   * it. Null while it is not connected, for a pending row, and from an older
   * Host. A phone's page compares it with the Agent Phone app the client
   * bundles to offer an update over USB.
   */
  runtimeVersion: z.string().min(1).max(120).nullable().default(null),

  /**
   * The grant: every module this computer may ever advertise, fixed when it
   * was added. `modules` says what it is advertising now, which may be less.
   */
  allowedModules: z.array(RunnerModuleNameSchema).max(5),
  modules: z.object({
    agents: MachineModuleSummarySchema.optional(),
    browser: MachineModuleSummarySchema.optional(),
    integrations: MachineModuleSummarySchema.optional(),
    messaging: MachineModuleSummarySchema.optional(),
    shell: MachineModuleSummarySchema.optional(),
  }),
  name: z.string(),
  ownership: z.enum(["mine", "deployment"]),
  revocable: z.boolean(),
  status: z.enum(["online", "offline", "pending", "needs-update", "updating", "update-pending"]),
  /**
   * A temporary computer, which exists only while it is connected: the Home removes it once its
   * Runner has been gone past a grace. Absent on every other device.
   */
  lifecycle: z.literal("temporary").optional(),
  /**
   * This device is refused until its owner signs in on it again. Absent otherwise, and while it
   * is connected.
   */
  signInRequired: z.literal(true).optional(),
  /**
   * Why the Home lets this device in no more, as a finished sentence: its own connection, the app
   * on a phone, or the computer a phone's screen comes through. Absent while it may come.
   */
  refused: z.string().min(1).max(500).optional(),
  /**
   * The Home started a moment ago and this device had no time to come back, so whether it is awake
   * isn't known: nothing may be said of it. Absent once it connects, or the moment has passed.
   */
  unconfirmed: z.literal(true).optional(),
  /**
   * The Linux computer of a Cloud Computer that Opensteer left: turned off, and deleted with it
   * unless Opensteer moves back. Settings, Cloud Computer says until when. Absent while connected.
   */
  leftBehind: z.literal(true).optional(),
});
export type MachineSummary = z.infer<typeof MachineSummarySchema>;

/**
 * `LiveMachineFactsSchema` as a client reads it: a newer Host may add facts without making an
 * older app reject the entire machines list.
 */
const LiveMachineFactsViewSchema = z.object({
  ...LiveMachineFactsSchema.shape,
  power: z.object(RunnerMachinePowerSchema.shape).optional(),
});

/**
 * `machines.list` reads each computer with the tasks placed on it and its live memory, CPU, power
 * and running-task facts, read at projection time. The `machine` resource leaves both out so
 * neither task writes nor heartbeats move its revision.
 */
export const MachineListSummarySchema = MachineSummarySchema.extend({
  workspaceReturn: WorkspaceReturnSchema.optional(),
  /** Threads placed here, which lose the computer they run on with it. */
  pinnedThreads: z.number().int().nonnegative().max(1_000_000),
  /** Live memory, CPU, power and running-task facts from the Runner's last heartbeat. */
  live: LiveMachineFactsViewSchema.optional(),
});
export type MachineListSummary = z.infer<typeof MachineListSummarySchema>;

export const DeviceMachineSummarySchema = MachineSummarySchema.extend({
  ...DeviceViewSchema.shape,
})
  .refine((machine) => machine.status !== "pending", "Pending enrollment is not a Device")
  .refine(
    (machine) =>
      machine.selfRunnerId !== null ||
      (machine.allowedModules.length === 0 &&
        Object.keys(machine.modules).length === 0 &&
        machine.runtimeVersion === null &&
        machine.fullDiskAccess === null),
    "A Device without a self Runner has no execution modules or runtime",
  );
export type DeviceMachineSummary = z.infer<typeof DeviceMachineSummarySchema>;

export const DeviceConnectedNoticeSchema = z.object({
  deviceId: DeviceIdSchema,
  name: z.string().min(1).max(120),
  connectedAt: IsoDateTimeSchema,
});
export type DeviceConnectedNotice = z.infer<typeof DeviceConnectedNoticeSchema>;

export const RemovedDeviceSummarySchema = z.object({
  id: DeviceIdSchema,
  name: z.string().min(1).max(120),
  runnerId: RunnerIdSchema.nullable(),
  environmentIds: z.array(EnvironmentIdSchema).max(32),
  removedAt: IsoDateTimeSchema,
});
export type RemovedDeviceSummary = z.infer<typeof RemovedDeviceSummarySchema>;
