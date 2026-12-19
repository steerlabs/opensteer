import { normalizeToolError } from "@opensteer/agent-tools";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { deviceCapabilityName } from "./device-capabilities.js";
import { devicePermissionFeature, type Blocked, type MacPermission } from "@opensteer/core";
import type { IntegrationReadiness } from "@opensteer/integration-core";

/**
 * The sentence a connected agent reads for a device's refusal, or null where it reads the same as
 * any agent. It is told the person's switch is off and that turning it on is the person's, or that
 * the device it was shown is offline, by the name it was shown: it has no tool to ask with.
 */
export function deviceRefusalSentence(
  error: DeviceAccessRefusal,
  connection: boolean,
): string | null {
  if (!connection) return null;
  if (error.reason === "device-access-off" && !error.useOn)
    return `Agents can't use ${error.machineName ?? "this device"}. The person can turn it on in Opensteer.`;
  if (error.reason === "device-access-off")
    return `${deviceCapabilityName(error.capability ?? "agents")} access is off on ${error.machineName ?? "this device"}. The person can turn it on in Opensteer.`;
  if (error.reason === "device-offline") return `${error.machineName ?? "This device"} is offline.`;
  if (error.reason === "device-asleep") return `${error.machineName ?? "This device"} is asleep.`;
  if (error.reason === "device-stopped")
    return `Agents are stopped on ${error.machineName ?? "this device"}.`;
  return null;
}

/** What a device's refusal blocks, worded for a connected agent when `connection` is set. */
export function deviceAccessBlocked(error: unknown, connection = false): Blocked | undefined {
  if (!(error instanceof DeviceAccessRefusal)) return undefined;
  const sentence = deviceRefusalSentence(error, connection || error.capability === undefined);
  const { code, message, next } = normalizeToolError({
    code: error.code,
    message: error.message,
    reason: error.reason,
    computerId: error.machineId,
    capability: error.capability,
    ...(error.reason === "device-access-off" && !error.useOn
      ? {
          next: "Do not request access. Tell the person agents can't use that device; they can turn it on in Opensteer.",
        }
      : error.reason === "device-stopped"
        ? {
            next: "Tell the person agents are stopped on it; work there can continue once they resume them on that computer.",
          }
        : error.reason === "device-asleep"
          ? { next: "Tell the person it is asleep; work can continue once it wakes." }
          : error.reason === "device-offline"
            ? { next: "Continue without it and tell the person what the message says." }
            : {}),
  });
  return sentence
    ? {
        code,
        message: sentence,
        // As a Mac app on an offline Mac says it (computer-use-discovery.ts).
        next:
          error.reason === "device-offline"
            ? "The person can bring it online; other work can continue."
            : error.reason === "device-asleep"
              ? "It can be used again once it wakes; other work can continue."
              : error.reason === "device-stopped"
                ? "The person can resume agents there; other work can continue."
                : "Continue without this device.",
      }
    : { code, message, next: next ?? "Continue without this device." };
}

/** What a call is blocked by when only a permission on its device is missing. */
export const permissionRequiredCode = "permission_required";

/**
 * A permission the person has off on a device. A task's own call asks for it (`DeviceNeedAsk`); an
 * agent in another app has no task to ask in, so it passes on the page that turns it on.
 */
export function permissionBlocked(input: {
  readonly permission: MacPermission;
  readonly device: string;
  /** The tool whose call asks. A script's own calls never do. */
  readonly tool: "computer_use" | "plugin_call";
  /** The device's page, for an agent in another app. */
  readonly link?: string | undefined;
}): Blocked {
  return {
    code: permissionRequiredCode,
    message: `${devicePermissionFeature(input.permission)} is off on ${input.device}.`,
    next: input.link
      ? `Tell the person to turn it on at ${input.link}, then try again.`
      : `Use ${input.tool}. Opensteer asks the person to turn it on, then the call runs.`,
  };
}

/**
 * A data app the person approved that its device cannot serve now (Opensteer there needing an
 * update, a helper not running): the device's own reason, as the person's device page and an
 * agent's device state say it, and that the next move is the person's, on that device.
 */
export function deviceAppUnavailable(input: {
  readonly detail: string;
  readonly app: string;
  readonly device: string;
}): Blocked {
  return {
    code: "unavailable",
    message: input.detail.slice(0, 2000),
    next: `The person finishes this on ${input.device}. Tell them what the message says, and continue without ${input.app} on ${input.device} until then.`,
  };
}

export function deviceAppBlocked(
  readiness: IntegrationReadiness | undefined,
  input: {
    name: string;
    /** The app's own title and its device's name, for the person's move on that device. */
    app: string;
    device: string;
    dataApp: string;
    computerId: string;
    readOnlyGrant: boolean;
    link?: string | undefined;
  },
): Blocked | undefined {
  if (readiness?.permission)
    return permissionBlocked({
      permission: readiness.permission,
      device: input.device,
      tool: "plugin_call",
      link: input.link,
    });
  if (readiness?.code === "INTEGRATION_UNAVAILABLE" && readiness.detail)
    return deviceAppUnavailable({ detail: readiness.detail, app: input.app, device: input.device });
  const blocked = localTargetBlocked(readiness, input.name, {
    dataApp: input.dataApp,
    computerId: input.computerId,
  });
  // The person approved this data app for reading only: that is the true reason, whoever asks,
  // before the task's own read-only mode.
  if (
    (blocked?.code === "access_required" || blocked?.code === "read_only_task") &&
    input.readOnlyGrant
  )
    return {
      code: "access_denied",
      message: `${input.name} allows reading only.`,
      next: "Use its read operations. The person can allow changes in the device's settings in Opensteer.",
    };
  return blocked;
}

export function localTargetBlocked(
  readiness: IntegrationReadiness | undefined,
  name: string,
  target: { dataApp: string; computerId?: string } | { server: string } = { server: name },
): Blocked | undefined {
  if (!readiness || readiness.code === "READY") return undefined;
  if (readiness.code === "ACCESS_GRANT_REQUIRED" && readiness.requiredAccess === null)
    throw new Error("Access-grant readiness must name its required access");
  const ownerAction = (access: string) =>
    "dataApp" in target
      ? "Ask the person to manage this data app in the device's settings in Opensteer."
      : `Ask the person to allow ${access} access to this server in Plugins in Opensteer.`;
  switch (readiness.code) {
    case "READ_ONLY_TASK":
      return {
        code: "read_only_task",
        message: "This task runs read-only.",
        next: "Use read operations. The person can change this task's access mode to allow changes; another app or server grant cannot raise this task's ceiling.",
      };
    case "ACCESS_GRANT_REQUIRED":
      return {
        code: "access_required",
        message: `${name} requires an access grant.`,
        next: ownerAction(readiness.requiredAccess ?? "read-write"),
      };
    case "USER_AUTHORIZATION_REQUIRED":
    case "REAUTHORIZATION_REQUIRED":
      return {
        code: "setup_required",
        message: `${name} needs the person's setup or approval.`,
        next: ownerAction("read-write"),
      };
    case "INTEGRATION_UNAVAILABLE":
      return {
        code: "unavailable",
        message: `${name} is unavailable${readiness.detail ? `: ${readiness.detail.slice(0, 240).replace(/[.!?]+$/, "")}` : ""}.`,
        next: "Continue without it and tell the person what the message says.",
      };
  }
}
