import {
  bucketBootDurationMs,
  type TelemetryEventPayload,
  type TelemetryPersonalBootStep,
} from "@opensteer/control-plane-protocol/telemetry";
import type { DesktopPersonalDeploymentStatus } from "@opensteer/protocol/desktop";

/**
 * Observes Personal Deployment supervisor transitions and emits one crisp
 * `personal_boot` event per real boot attempt (ignoring post-boot runtime
 * degradation flaps so they are never misreported as fast boots).
 */
export function attachPersonalBootTelemetry(options: {
  readonly subscribe: (listener: (status: DesktopPersonalDeploymentStatus) => void) => () => void;
  readonly record: (payload: TelemetryEventPayload) => void;
  readonly now?: () => number;
}): () => void {
  const now = options.now ?? (() => Date.now());
  let bootStartMs: number | null = null;
  let lastStep: TelemetryPersonalBootStep = "checking-computer";

  return options.subscribe((status) => {
    if (status.step) lastStep = status.step;

    if (status.state === "checking" || status.state === "starting") {
      if (bootStartMs === null) bootStartMs = now();
      return;
    }

    if (status.state === "stopped" || status.state === "stopping") {
      bootStartMs = null;
      return;
    }

    // Only emit `personal_boot` when completing a real boot attempt.
    if (bootStartMs === null) return;

    const durationBucket = bucketBootDurationMs(Math.max(0, now() - bootStartMs));
    bootStartMs = null;

    if (status.state === "ready") {
      options.record({
        name: "personal_boot",
        properties: {
          outcome: "ready",
          step: "ready",
          durationBucket,
        },
      });
      return;
    }

    const issueCode = status.issue?.code;
    const issueComponent = status.issue?.component;

    options.record({
      name: "personal_boot",
      properties: {
        outcome: status.state,
        step: lastStep,
        durationBucket,
        ...(issueCode ? { issueCode } : {}),
        ...(issueComponent ? { issueComponent } : {}),
      },
    });

    // `update-required` means the app needs an upgrade, not a runtime failure.
    if (status.state === "degraded" || status.state === "repair-required") {
      options.record({
        name: "runtime_error",
        properties: {
          component: issueComponent ?? "desktop",
          code: "personal_boot_failed",
        },
      });
    }
  });
}
