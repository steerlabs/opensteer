import { workspaceBrowsers, machineSelfRunnerId, type HostClient } from "@opensteer/client/host";
import type { TabTarget } from "@opensteer/core";
import { hostApiVersion } from "@opensteer/deployment-authority";
import { preconnectNativeMediaLink } from "../../modules/phone-display/src/preconnect.js";
import { getNativeLifecyclePhase } from "../phone-browser/state.js";
import {
  getMobileMediaHost,
  getMobileMockMedia,
  mediaWebSocketUrlForOrigin,
} from "./media-host-registry.js";

function isRemotePageTarget(
  hostClient: HostClient,
  target: TabTarget,
  localMachineId: string | null | undefined,
): boolean {
  if (target.kind !== "page") return false;
  if (!localMachineId) return true;
  if ("computerId" in target && target.computerId === localMachineId) return false;
  if ("profileId" in target && target.profileId) {
    const snapshot = hostClient.getSnapshot();
    const profile = snapshot.browserProfiles.find(({ id }) => id === target.profileId);
    if (profile?.homeRunnerId) {
      const home = snapshot.machines.find(
        (machine) => machineSelfRunnerId(machine) === profile.homeRunnerId,
      );
      if (home?.id === localMachineId) return false;
    }
  }
  return true;
}

/**
 * Warms the pooled native `/v1/media` WebSocket concurrently with a submitted
 * foreground remote webpage open so the TLS+Upgrade handshake overlaps with
 * `tab.open` and remote browser page creation. Never wakes a browser or
 * subscribes to any target, and never runs in the background or for local tabs.
 */
export function preconnectRemotePageMedia(
  hostClient: HostClient,
  target: TabTarget,
  options?: {
    readonly foreground?: boolean;
    readonly localMachineId?: string | null;
  },
): void {
  const foreground = options?.foreground ?? getNativeLifecyclePhase() !== "background";
  if (!foreground || workspaceBrowsers(hostClient).forTarget(target).hosted) return;
  const snapshot = hostClient.getSnapshot();
  if (
    snapshot.session !== "authenticated" ||
    snapshot.user === null ||
    snapshot.deploymentId === null
  ) {
    return;
  }
  if (!isRemotePageTarget(hostClient, target, options?.localMachineId)) return;
  if (getMobileMockMedia(hostClient) !== null) return;
  const binding = getMobileMediaHost(hostClient);
  if (!binding) return;

  const scope = { deploymentId: snapshot.deploymentId, userId: snapshot.user.id };
  const endpointUrl = mediaWebSocketUrlForOrigin(binding.origin);
  const apiVersion = String(binding.apiVersion?.() ?? hostApiVersion);
  const cached = binding.authorization.cached();
  if (cached) {
    preconnectNativeMediaLink(endpointUrl, cached, apiVersion);
    return;
  }
  void binding.authorization
    .current()
    .then((header) => {
      if (!header || getNativeLifecyclePhase() === "background") return;
      const current = hostClient.getSnapshot();
      if (
        current.session !== "authenticated" ||
        current.user === null ||
        current.deploymentId !== scope.deploymentId ||
        current.user.id !== scope.userId
      ) {
        return;
      }
      preconnectNativeMediaLink(endpointUrl, header, apiVersion);
    })
    .catch(() => undefined);
}
