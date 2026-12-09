import {
  OpensteerError,
  type DeviceId,
  type DeviceNeed,
  type DevicePermissionKey,
  type DevicePermissionState,
  type RunnerId,
} from "@opensteer/core";
import { deviceSwitchAdmits, type DatabaseSchema } from "@opensteer/database";
import { deviceAccess } from "@opensteer/protocol";
import type { Kysely } from "kysely";

/**
 * The capability a tool or a Run's target is refused by here, by its open id ("browser", "apps",
 * "files", "commands", or an app's). The Agents switch is not one of them: the Home reads it where
 * a task is placed (`environmentAgentsOff`: a new task there is refused, a queued Run there is
 * held).
 */
export type DeviceCapability = string;
export class DeviceAccessRefusal extends OpensteerError {
  override readonly reason:
    "device-access-off" | "device-asleep" | "device-offline" | "device-stopped";
  readonly machineId: DeviceId;
  readonly capability: DeviceCapability | undefined;
  /** The device's name, when the refusal knows it. */
  readonly machineName: string | undefined;
  /** False when the device's "Let agents use" switch is off: nothing there can be asked for. */
  readonly useOn: boolean;
  constructor(
    reason: "device-access-off" | "device-asleep" | "device-offline" | "device-stopped",
    machineId: DeviceId,
    capability: DeviceCapability | "agents",
    machineName?: string,
    /** False when the device's "Let agents use" switch is off: agents can't ask for anything. */
    useOn = true,
  ) {
    super({
      code:
        reason === "device-offline" || reason === "device-asleep" || reason === "device-stopped"
          ? "runner_offline"
          : "forbidden",
      reason,
      message:
        reason === "device-stopped"
          ? "Agents are stopped on this device. Wait until the person resumes them there."
          : reason === "device-asleep"
            ? "This device is asleep. Wait until it wakes before using it."
            : reason === "device-offline"
              ? "Device is offline. Do not request access."
              : !useOn
                ? `Agents can't use ${machineName ?? "this device"}. Do not request access.`
                : capability === "agents"
                  ? "Agents access is off. The person can turn it on in Opensteer."
                  : `${capability} is off. Use computer_access_request if needed.`,
      details: {
        machineId,
        ...(capability === "agents" ? {} : { capability }),
        ...(machineName ? { machineName } : {}),
      },
      ...(reason === "device-access-off" && !useOn
        ? {
            next: "Do not request access. Tell the person agents can't use that device; they can turn it on in Opensteer.",
          }
        : {}),
    });
    this.reason = reason;
    this.machineId = machineId;
    this.capability = capability === "agents" ? undefined : capability;
    this.machineName = machineName;
    this.useOn = useOn;
  }
}
function useOn(accessPolicy: unknown): boolean {
  return (
    typeof accessPolicy === "object" &&
    accessPolicy !== null &&
    deviceAccess(accessPolicy as Parameters<typeof deviceAccess>[0]).use
  );
}

/** A device's switches and name, as a read the caller already made of it gives them. */
export interface KnownDevice {
  readonly accessPolicy: unknown;
  readonly name: string;
  readonly removed: boolean;
}

export async function requireDeviceAccess(
  database: Kysely<DatabaseSchema>,
  machineId: DeviceId,
  capability: DeviceCapability,
  online: boolean,
  options: { readonly asleep?: boolean; readonly stopped?: boolean } = {},
  /** What a listing already read of the device: no statement is sent for it again. */
  known?: KnownDevice,
): Promise<void> {
  const runner = known
    ? { accessPolicy: known.accessPolicy, name: known.name, removedAt: known.removed ? 0 : null }
    : await database
        .selectFrom("devices")
        .select(["accessPolicy", "name", "removedAt"])
        .where("id", "=", machineId)
        .executeTakeFirst();
  if (!runner || runner.removedAt)
    throw new OpensteerError({ code: "not_found", message: "Active computer not found" });
  // The person's Stop on the computer itself holds whether or not it is connected.
  if (options.stopped)
    throw new DeviceAccessRefusal("device-stopped", machineId, capability, runner.name);
  if (!online)
    throw new DeviceAccessRefusal(
      options.asleep ? "device-asleep" : "device-offline",
      machineId,
      capability,
      runner.name,
    );
  if (!deviceSwitchAdmits(runner.accessPolicy, capability))
    throw new DeviceAccessRefusal(
      "device-access-off",
      machineId,
      capability,
      runner.name,
      useOn(runner.accessPolicy),
    );
}

/**
 * Resolves the Runner's active self Device and checks its capability access in
 * a single query rather than reading `deviceDrivers`/`devices` twice.
 */
export async function requireRunnerDeviceAccess(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  capability: DeviceCapability,
  online: boolean,
  options: {
    readonly asleep?: boolean;
    readonly stopped?: boolean;
    readonly agents?: boolean;
  } = {},
): Promise<void> {
  const runner = await database
    .selectFrom("deviceDrivers")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select(["devices.id", "devices.accessPolicy", "devices.name"])
    .where("deviceDrivers.runnerId", "=", runnerId)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    .executeTakeFirst();
  if (!runner)
    throw new OpensteerError({ code: "not_found", message: "Active self Device not found" });
  if (options.stopped)
    throw new DeviceAccessRefusal("device-stopped", runner.id, capability, runner.name);
  if (!online)
    throw new DeviceAccessRefusal(
      options.asleep ? "device-asleep" : "device-offline",
      runner.id,
      capability,
      runner.name,
    );
  if (!deviceSwitchAdmits(runner.accessPolicy, capability))
    throw new DeviceAccessRefusal(
      "device-access-off",
      runner.id,
      capability,
      runner.name,
      useOn(runner.accessPolicy),
    );
  if (options.agents && !deviceSwitchAdmits(runner.accessPolicy, "agents"))
    throw new DeviceAccessRefusal(
      "device-access-off",
      runner.id,
      "agents",
      runner.name,
      useOn(runner.accessPolicy),
    );
}

export type DeviceNeedsEvaluationResult =
  | { readonly kind: "not_found" }
  | { readonly kind: "refused"; readonly refusal: DeviceAccessRefusal }
  | {
      readonly kind: "ask";
      readonly deviceId: DeviceId;
      readonly deviceName: string;
      readonly needs: readonly DeviceNeed[];
    }
  | {
      readonly kind: "allow";
      readonly deviceId: DeviceId;
      readonly deviceName: string;
    };

/**
 * Evaluates Home-owned requirements for using a device capability (and optionally an
 * app approval or a live OS permission reported by the device itself).
 *
 * Callers MUST check ownership and connected-agent grants BEFORE calling this function
 * so anything outside a grant always returns `not_found` and never raises an ask.
 */
export async function evaluateDeviceNeeds(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly deviceId: DeviceId;
    readonly capability: DeviceCapability;
    readonly online: boolean;
    readonly asleep?: boolean;
    readonly stopped?: boolean;
    readonly known?: KnownDevice;
    readonly app?: {
      readonly approved: boolean;
      readonly appName: string;
      readonly bundleId?: string | null;
      readonly definitionId?: string;
      readonly offerAlwaysAllow?: boolean;
    };
    readonly liveOsPermission?: {
      readonly permission: DevicePermissionKey;
      readonly state: DevicePermissionState;
    };
    readonly updateMinVersion?: string;
  },
): Promise<DeviceNeedsEvaluationResult> {
  const device = input.known
    ? {
        accessPolicy: input.known.accessPolicy,
        name: input.known.name,
        removedAt: input.known.removed ? new Date(0) : null,
      }
    : await database
        .selectFrom("devices")
        .select(["accessPolicy", "name", "removedAt"])
        .where("id", "=", input.deviceId)
        .executeTakeFirst();
  if (!device || device.removedAt !== null) return { kind: "not_found" };
  if (input.stopped) {
    return {
      kind: "refused",
      refusal: new DeviceAccessRefusal(
        "device-stopped",
        input.deviceId,
        input.capability,
        device.name,
      ),
    };
  }
  const needs: DeviceNeed[] = [];
  if (!input.online) {
    if (!input.asleep) {
      return {
        kind: "refused",
        refusal: new DeviceAccessRefusal(
          "device-offline",
          input.deviceId,
          input.capability,
          device.name,
        ),
      };
    }
    needs.push({
      kind: "awake",
      deviceId: input.deviceId,
      deviceName: device.name,
      settledOn: "device",
    });
  }
  // A device agents may not use takes no asks: refused, never queued.
  if (!useOn(device.accessPolicy))
    return {
      kind: "refused",
      refusal: new DeviceAccessRefusal(
        "device-access-off",
        input.deviceId,
        input.capability,
        device.name,
        false,
      ),
    };
  if (!deviceSwitchAdmits(device.accessPolicy, input.capability)) {
    needs.push({
      kind: "switch",
      deviceId: input.deviceId,
      deviceName: device.name,
      capability: input.capability,
      settledOn: "any-client",
    });
  }
  if (input.app && !input.app.approved) {
    needs.push({
      kind: "app-approval",
      deviceId: input.deviceId,
      deviceName: device.name,
      appName: input.app.appName,
      bundleId: input.app.bundleId ?? null,
      ...(input.app.definitionId ? { definitionId: input.app.definitionId } : {}),
      offerAlwaysAllow: input.app.offerAlwaysAllow ?? true,
      settledOn: "device",
    });
  }
  if (input.liveOsPermission && input.liveOsPermission.state !== "granted") {
    needs.push({
      kind: "os-permission",
      deviceId: input.deviceId,
      deviceName: device.name,
      permission: input.liveOsPermission.permission,
      state: input.liveOsPermission.state,
      settledOn: "device",
    });
  }
  if (input.updateMinVersion) {
    needs.push({
      kind: "update",
      deviceId: input.deviceId,
      deviceName: device.name,
      minVersion: input.updateMinVersion,
      settledOn: "device",
    });
  }
  if (needs.length > 0) {
    return {
      kind: "ask",
      deviceId: input.deviceId,
      deviceName: device.name,
      needs,
    };
  }
  return {
    kind: "allow",
    deviceId: input.deviceId,
    deviceName: device.name,
  };
}
