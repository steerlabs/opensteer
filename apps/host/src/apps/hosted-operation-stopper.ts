import type { HostedAppOperationStatus } from "@opensteer/control-plane-protocol";
import type { AppId } from "@opensteer/core";
import type { HostedOperationOutcome, OpenHostedAttempt } from "@opensteer/database";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";

/**
 * What the Home's record of an attempt settles to, from the service's exact status. Null while
 * the attempt is not terminal: it may still replace what links serve.
 */
export function hostedOperationOutcome(
  status: HostedAppOperationStatus | null | undefined,
): HostedOperationOutcome | null {
  if (!status?.terminal) return null;
  if (status.state === "failed") return "failed";
  // A succeeded attempt that is not live ended without serving links (the plugin was removed).
  return status.state === "succeeded" && status.live ? "live" : "cancelled";
}

export interface HostedOperationStopperOptions {
  readonly client: Pick<HostedAppsClientPort, "cancel" | "operation">;
  readonly settle: (input: {
    readonly pluginId: string;
    readonly operationId: string;
    readonly outcome: HostedOperationOutcome;
  }) => Promise<boolean>;
}

/**
 * Stops one hosted attempt for Disconnect: cancels exactly the named operation (which fences one
 * that has not arrived) and settles the Home's record only on terminal evidence. Anything else
 * leaves the attempt unknown and open, for the next stop to ask again; the publish itself is
 * never retried.
 */
export async function stopHostedAttempt(
  options: HostedOperationStopperOptions,
  attempt: OpenHostedAttempt,
): Promise<"ended" | "unknown"> {
  const appId = attempt.pluginId as AppId;
  let status: HostedAppOperationStatus | null | undefined;
  let unrecorded = false;
  try {
    const cancelled = await options.client.cancel(appId, { operationId: attempt.operationId });
    status = cancelled.operation;
    // The service holds no record of the plugin: a deploy names that record, so none can land.
    unrecorded = cancelled.removed && cancelled.hostedApp === null && !cancelled.operation;
  } catch {
    status = undefined;
  }
  if (unrecorded) return settle(options, attempt, "cancelled");
  if (!hostedOperationOutcome(status)) {
    try {
      status = await options.client.operation(appId, attempt.operationId);
    } catch {
      return "unknown";
    }
  }
  const outcome = hostedOperationOutcome(status);
  return outcome ? settle(options, attempt, outcome) : "unknown";
}

async function settle(
  options: HostedOperationStopperOptions,
  attempt: OpenHostedAttempt,
  outcome: HostedOperationOutcome,
): Promise<"ended"> {
  await options.settle({ pluginId: attempt.pluginId, operationId: attempt.operationId, outcome });
  return "ended";
}
