import { DeviceRefusalContextSchema } from "@opensteer/protocol";
import type { AgentToolAccess, AgentToolFailure } from "@opensteer/agent-tools";
import {
  ToolBlockedError,
  OpensteerError,
  hiddenTargetMessage,
  isRaisedBeforeEffect,
} from "@opensteer/core";
import { formatIssues } from "@opensteer/shared/validationIssues";
import { z } from "zod";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { isBrowserNotOpened } from "../browser/browser-not-opened.js";
import { BrowserCdpConnectionEnded } from "../browser/browser-service.js";
import { ComputerMcpSessionError } from "../computer-apps/computer-app-hub.js";
import { ComputerUseError } from "../computer-use/computer-use-service.js";
import { pluginFailure, pluginTargetUnavailableReason } from "../plugins/engine-protocol.js";
import { PluginServiceError } from "../plugins/plugin-service.js";

export const internalToolFailureCode = "internal";
export const uncertainMutationMessage =
  "This change may have happened. Check the current state before retrying.";
export const uncertainMutationNext =
  "Check the current state first. If you passed an operationKey, reuse the same one if you retry; if you didn't, only retry after confirming the change didn't happen.";
export const uncertainMutationEndedNext =
  "Do not retry. Ask the person to check the current state before repeating the change.";

export function uncertainCommandFailure(error: unknown): OperationOutcomeUnknown | undefined {
  if (!(error instanceof OperationOutcomeUnknown)) return undefined;
  return error.next
    ? error
    : new OperationOutcomeUnknown(uncertainMutationMessage, error.ending, uncertainMutationNext);
}

/**
 * Only text written for the caller reaches it. Anything else could carry a
 * query, a path or a provider's response, so it is logged instead. Whether a
 * retry is safe follows the tool: the Host never repeats an uncertain effect.
 */
export function agentToolFailure(
  error: unknown,
  access: AgentToolAccess,
  /** Which Devices this caller may learn of; a caller nobody vouched for learns none. */
  mayKnowDevice?: (deviceId: string) => boolean,
  /**
   * The caller acts under a connection's grant: the connection itself, or a Run in its lineage.
   * Every such caller is refused alike, here and nowhere else (rule 5, AD11).
   */
  connection = false,
): AgentToolFailure {
  if (error instanceof OperationOutcomeUnknown)
    return {
      code: "outcome_unknown",
      message: error.message,
      next: error.next ?? "Observe before repeating an effectful call.",
      retryable: false,
    };
  if (error instanceof ToolBlockedError) return error.blocked;
  // A target lookup can fail in the Home's grant check or in the engine's installation lookup.
  if (
    connection &&
    ((error instanceof OpensteerError &&
      (error.reason === "target-unavailable" ||
        error.reason === pluginTargetUnavailableReason ||
        error.code === "not_found")) ||
      (error instanceof PluginServiceError &&
        (error.code === "forbidden" ||
          (error.code === "engine" &&
            (error.tag === "AppNotFound" || error.tag === "SkillAppNotFound")))))
  )
    return { code: "not_found", message: hiddenTargetMessage, retryable: false };
  if (error instanceof PluginServiceError)
    return { ...pluginFailure(error, access === "read"), retryable: false };
  if (error instanceof Error && error.name === "AbortError")
    return {
      code: "outcome_unknown",
      message: "The tool call was cancelled; its outcome is unknown.",
      next: "Observe before repeating an effectful call.",
    };
  if (error instanceof z.ZodError) {
    return {
      code: "bad_request",
      message: `invalid_arguments: ${formatIssues(error.issues)}`,
      retryable: false,
    };
  }
  if (error instanceof OpensteerError && error.code !== "internal") {
    const device =
      error.reason === "device-access-off" ||
      error.reason === "device-offline" ||
      error.reason === "device-asleep" ||
      error.reason === "device-stopped"
        ? DeviceRefusalContextSchema.safeParse(error.details).data
        : undefined;
    const visible = device && (mayKnowDevice?.(device.machineId) ?? true);
    const named =
      device?.machineName &&
      (error.reason === "device-asleep" || error.reason === "device-stopped") &&
      mayKnowDevice?.(device.machineId)
        ? { device: { id: device.machineId, name: device.machineName } }
        : {};
    return {
      ...(visible ? { computerId: device.machineId, capability: device.capability } : {}),
      ...named,
      code: error.code,
      // Only of a call that is this one step. A script's earlier steps may have done something.
      message:
        isBrowserNotOpened(error) && isRaisedBeforeEffect(error)
          ? error.message + " Nothing was done."
          : error.message,
      next: error.next,
      reason: error.reason,
      retryable: error.retryable,
    };
  }
  if (error instanceof ComputerUseError) {
    return { code: "conflict", message: error.message, retryable: error.retryable };
  }
  if (error instanceof ComputerMcpSessionError) {
    return { code: "conflict", message: error.message, retryable: false };
  }
  if (error instanceof BrowserCdpConnectionEnded) {
    if (
      error.message === "The browser task ended." ||
      error.message === "This task's browser access has ended."
    ) {
      return {
        code: "forbidden",
        message: "Run tool authority has ended",
        retryable: false,
      };
    }
    if (error.message === "This device's browser access was turned off.") {
      return { code: "forbidden", message: error.message, retryable: false };
    }
    return { code: "conflict", message: error.message, retryable: false };
  }
  return {
    code: internalToolFailureCode,
    message: "Opensteer hit an internal error.",
    next:
      access === "read"
        ? null
        : "The change may have taken effect. Check the current state before retrying.",
    retryable: false,
  };
}
