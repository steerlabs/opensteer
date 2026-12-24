import { normalizeToolError } from "@opensteer/agent-tools";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { deviceCapabilityName } from "./device-capabilities.js";
import { devicePermissionFeature, type Blocked, type MacPermission } from "@opensteer/core";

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
  /** The device's page, for an agent in another app. */
  readonly link?: string | undefined;
}): Blocked {
  return {
    code: permissionRequiredCode,
    message: `${devicePermissionFeature(input.permission)} is off on ${input.device}.`,
    next: input.link
      ? `Tell the person to turn it on at ${input.link}, then try again.`
      : "Use computer_use. Opensteer asks the person to turn it on, then the call runs.",
  };
}

/** One of an iPhone's own features that iOS keeps off, to an agent with no task to ask in. */
export function featureOff(input: { readonly feature: string; readonly device: string }): Blocked {
  return {
    code: permissionRequiredCode,
    message: `${input.feature} is off on ${input.device}.`,
    next: `Tell the person to turn it on in Opensteer on ${input.device}, then try again.`,
  };
}

/** An iPhone's own features work while Opensteer is open on it: closed, behind another app or off, it is only gone. */
export function iphoneUnreachable(name: string): Blocked {
  return {
    code: "computer_offline",
    message: `${name} is not reachable. It works while Opensteer is open on it.`,
    next: `Ask the person to open Opensteer on ${name}, then try again. Other work can continue.`,
  };
}

/**
 * An app or feature agents may use that its device cannot serve now (Opensteer there needing an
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
