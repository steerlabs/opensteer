import { randomUUID } from "node:crypto";
import { DeviceIdSchema, type DeploymentId, type DeviceId } from "@opensteer/core";
import type { ChromeNativeResponse } from "@opensteer/protocol/browser-sources";
import { DesktopHostApiError } from "../connections/desktop-host-api.js";

export interface ChromeNativeLocalTarget {
  readonly deploymentId: DeploymentId;
  readonly deviceId: DeviceId;
}

export interface ChromeNativeConnectPorts {
  readonly computerName: () => Promise<string>;
  readonly isSignedIn: () => Promise<boolean>;
  readonly pair: (input: {
    readonly deploymentId: DeploymentId;
    readonly deviceId: DeviceId;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly invitation: string }>;
  readonly resolveLocalTarget: () => Promise<ChromeNativeLocalTarget | null>;
}

function defaultChromeName(machineName: string): string {
  const trimmed = machineName.trim();
  const base = trimmed ? `Chrome on ${trimmed}` : "Chrome on Mac";
  return base.slice(0, 120);
}

/**
 * Handles one connect request from the Chrome native messaging helper.
 * Refuses when nobody is signed in or this Mac is not connected to Opensteer;
 * otherwise obtains a fresh device-bound invitation through the same Host API
 * channel the desktop app uses for commands.
 */
export function createChromeNativeConnectHandler(
  ports: ChromeNativeConnectPorts,
): () => Promise<ChromeNativeResponse> {
  return async () => {
    if (!(await ports.isSignedIn())) {
      return { ok: false, reason: "not-signed-in" };
    }
    const target = await ports.resolveLocalTarget();
    if (!target) {
      return { ok: false, reason: "not-connected" };
    }
    const deviceId = DeviceIdSchema.parse(target.deviceId);
    try {
      const [{ invitation }, name] = await Promise.all([
        ports.pair({
          deploymentId: target.deploymentId,
          deviceId,
          idempotencyKey: `chrome-native:${randomUUID()}`,
        }),
        ports.computerName().catch(() => ""),
      ]);
      return {
        defaultName: defaultChromeName(name),
        invitation,
        ok: true,
      };
    } catch (error) {
      if (error instanceof DesktopHostApiError && error.code === "unauthorized") {
        return { ok: false, reason: "not-signed-in" };
      }
      return { ok: false, reason: "unavailable" };
    }
  };
}
