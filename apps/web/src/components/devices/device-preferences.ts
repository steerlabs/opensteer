import { DeploymentIdSchema } from "@opensteer/core";
import { desktopBridge } from "../../desktop/desktop-bridge.js";

/** Per-window conveniences only: the Host and desktop main own the device itself. */
export type DeviceSetupStep = "choose" | "macos" | "ready";
type DeferredSetup = "use-from-anywhere" | "failed";

const notificationsKeyPrefix = "opensteer.device-notifications.v1:";
const notificationsMigratedKey = "opensteer.device-notifications.migrated-to-main.v1";
const notificationsKey = (deploymentId: string) => `${notificationsKeyPrefix}${deploymentId}`;
const setupKey = (deploymentId: string) => `opensteer.device-setup.v1:${deploymentId}`;
const deferredKey = (deploymentId: string) => `opensteer.device-setup-deferred.v1:${deploymentId}`;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Without storage this window simply doesn't remember it.
  }
}

export function deviceNotificationsOn(deploymentId: string): boolean {
  return read(notificationsKey(deploymentId)) !== "off";
}

export function setDeviceNotifications(deploymentId: string, on: boolean): void {
  write(notificationsKey(deploymentId), on ? null : "off");
  const parsed = DeploymentIdSchema.safeParse(deploymentId);
  if (parsed.success) {
    void desktopBridge()
      ?.setNotificationPreference?.({ deploymentId: parsed.data, enabled: on })
      .catch(() => undefined);
  }
}

/**
 * One-time migration of Homes muted in `localStorage` before Electron main
 * owned background notification preferences.
 */
export function migrateStoredDeviceNotificationsToDesktop(): void {
  const bridge = desktopBridge();
  if (!bridge?.setNotificationPreference) return;
  if (read(notificationsMigratedKey) === "1") return;
  try {
    const writes: Promise<void>[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(notificationsKeyPrefix)) continue;
      if (localStorage.getItem(key) !== "off") continue;
      const parsed = DeploymentIdSchema.safeParse(key.slice(notificationsKeyPrefix.length));
      if (!parsed.success) continue;
      writes.push(bridge.setNotificationPreference({ deploymentId: parsed.data, enabled: false }));
    }
    void Promise.all(writes).then(
      () => write(notificationsMigratedKey, "1"),
      () => undefined,
    );
  } catch {
    // Storage unavailable; skip migration quietly.
  }
}

export function rememberedSetupStep(deploymentId: string): DeviceSetupStep | null {
  const value = read(setupKey(deploymentId));
  return value === "choose" || value === "macos" || value === "ready" ? value : null;
}

export function rememberSetupStep(deploymentId: string, step: DeviceSetupStep | null): void {
  write(setupKey(deploymentId), step);
}

export function deferredSetup(deploymentId: string): DeferredSetup | null {
  const value = read(deferredKey(deploymentId));
  return value === "use-from-anywhere" || value === "failed" ? value : null;
}

/** Removes any legacy `"bind"` entry written by builds before desktop main owned binding. */
export function clearLegacyBindDeferredSetup(deploymentId: string): void {
  if (read(deferredKey(deploymentId)) === "bind") write(deferredKey(deploymentId), null);
}

export function rememberDeferredSetup(deploymentId: string, cause: DeferredSetup | null): void {
  write(deferredKey(deploymentId), cause);
}
