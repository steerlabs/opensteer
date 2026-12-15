import type { App } from "electron";

/**
 * Gives this process the Start menu shortcut's AppUserModelID before any window or notification
 * exists. Without it Windows files Opensteer's windows under a second taskbar button, unpins it,
 * and drops its toast notifications, which it attributes only to a shortcut's identity.
 */
export function configureWindowsAppIdentity(
  application: Pick<App, "setAppUserModelId">,
  appUserModelId: string,
): void {
  application.setAppUserModelId(appUserModelId);
}
