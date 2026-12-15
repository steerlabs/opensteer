import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { macAppIdentityOf, type DesktopAppIdentity } from "@opensteer/integration-core";
import { sharedAppIcons, type AppIconOwner } from "../host/app-icons.js";
import type { HostClient } from "../host/client.js";

const noSubscription = () => () => undefined;

/**
 * A Mac app's own icon, as base64 PNG, read from its Mac; null until an
 * authorized read answers, for a reader with no Host or no Mac, and for a
 * Windows or Linux app, whose computer draws no icon for Opensteer yet.
 */
export function useAppIcon(
  hostClient: HostClient | null,
  machineId: string | null | undefined,
  desktopIdentity: DesktopAppIdentity,
): string | null {
  const identity = macAppIdentityOf(desktopIdentity);
  const owner = hostClient ? sharedAppIcons(hostClient) : null;
  const getGeneration = useCallback(() => owner?.generation(machineId) ?? 0, [owner, machineId]);
  const generation = useSyncExternalStore(owner?.subscribe ?? noSubscription, getGeneration);
  const key =
    machineId && identity ? JSON.stringify([machineId, identity.bundleId.toLowerCase()]) : null;
  const [icon, setIcon] = useState<{
    owner: AppIconOwner;
    generation: number;
    key: string;
    png: string;
  } | null>(null);
  useEffect(() => {
    if (!owner || !machineId || key === null || !identity) return;
    let current = true;
    void owner.read(machineId, identity).then((png) => {
      if (current && png) setIcon({ owner, generation, key, png });
    });
    return () => {
      current = false;
    };
  }, [owner, generation, key]);
  return icon?.owner === owner && icon?.generation === generation && icon?.key === key
    ? icon.png
    : null;
}
