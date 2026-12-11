import type { BaseWindowConstructorOptions } from "electron";

/**
 * Helpers can draw alongside a workspace, but must never own a full-screen Space.
 * On macOS even showInactive() on an invisible, non-focusable window can switch
 * Spaces. Electron defaults to full-screen primary even for a "panel".
 */
export const auxiliaryWindowOptions = {
  fullscreenable: false,
  show: false,
  skipTaskbar: true,
} as const satisfies BaseWindowConstructorOptions;

/** A standalone panel can be ordered in without activating Opensteer. */
export function desktopPanelOptions(platform: NodeJS.Platform = process.platform) {
  return {
    ...auxiliaryWindowOptions,
    frame: false,
    hiddenInMissionControl: true,
    ...(platform === "darwin" ? { type: "panel" } : {}),
  } satisfies BaseWindowConstructorOptions;
}
