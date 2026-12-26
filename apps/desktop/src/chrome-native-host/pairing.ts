import { randomUUID } from "node:crypto";
import type { BrowserSourceId, DeploymentId } from "@opensteer/core";
import type {
  BrowserSourceSummary,
  ChromeNativeRequest,
  ChromeNativeResponse,
} from "@opensteer/protocol/browser-sources";
import { DesktopHostApiError } from "../connections/desktop-host-api.js";

/**
 * The Opensteer this Mac's Chrome connects to: the one whose main computer this Mac is, or one
 * this Mac is a device of.
 */
export interface ChromeNativeLocalTarget {
  readonly deploymentId: DeploymentId;
  readonly place: "main" | "device";
}

export interface ChromeNativeConnectPorts {
  /**
   * Binds this Mac's sign-in to its device with the device's key. The Home derives the
   * connection's device from that binding alone, so a device Mac binds before it asks.
   */
  readonly bindDeviceSession: (deploymentId: DeploymentId) => Promise<void>;
  readonly computerName: () => Promise<string>;
  readonly isSignedIn: () => Promise<boolean>;
  readonly pair: (input: {
    readonly deploymentId: DeploymentId;
    readonly idempotencyKey: string;
    readonly replaceSourceId?: BrowserSourceId;
  }) => Promise<{ readonly invitation: string; readonly pairingId?: string | undefined }>;
  readonly sources: (
    deploymentId: DeploymentId,
  ) => Promise<readonly Pick<BrowserSourceSummary, "id" | "pairingId">[]>;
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
 * otherwise obtains a fresh invitation through the same Host API channel the
 * desktop app uses for commands. The Home decides the connection's device from
 * this Mac's verified sign-in, never from anything sent here.
 */
export function createChromeNativeConnectHandler(
  ports: ChromeNativeConnectPorts,
): (request?: ChromeNativeRequest) => Promise<ChromeNativeResponse> {
  return async (request) => {
    if (!(await ports.isSignedIn())) {
      return { ok: false, reason: "not-signed-in" };
    }
    const target = await ports.resolveLocalTarget();
    if (!target) {
      return { ok: false, reason: "not-connected" };
    }
    const profile = request?.profiles?.find(
      (profile) => profile.deploymentId === target.deploymentId,
    );
    const replaces = profile?.sourceId;
    try {
      if (target.place === "device") await ports.bindDeviceSession(target.deploymentId);
      let targetId = replaces;
      if (profile?.pending) {
        // A lost reply can leave the old source retired. Only the Home can tell
        // us whether the previous link was consumed or its target is still live.
        const { pairingId, targetId: previous } = profile.pending;
        const matches = (await ports.sources(target.deploymentId)).filter(
          (source) => source.pairingId === pairingId || source.id === previous,
        );
        if (matches.length !== 1) return { ok: false, reason: "not-connected" };
        targetId = matches[0]!.id;
      }
      const [{ invitation, pairingId }, name] = await Promise.all([
        ports.pair({
          deploymentId: target.deploymentId,
          ...(targetId ? { replaceSourceId: targetId } : {}),
          idempotencyKey: `chrome-native:${randomUUID()}`,
        }),
        ports.computerName().catch(() => ""),
      ]);
      return {
        ...(replaces ? { replaces } : {}),
        ...(targetId && pairingId ? { pending: { targetId, pairingId } } : {}),
        defaultName: defaultChromeName(name),
        invitation,
        ok: true,
      };
    } catch (error) {
      if (error instanceof DesktopHostApiError && error.code === "unauthorized") {
        return { ok: false, reason: "not-signed-in" };
      }
      // "unavailable" also means an older desktop didn't understand the request.
      // Never retry a refused replacement as an untargeted pairing.
      return { ok: false, reason: replaces ? "not-connected" : "unavailable" };
    }
  };
}
