import type { BaseWindow } from "electron";

/** The window the person is in now: shown, not minimized, and holding the keyboard. */
export function isKeyWindow(window: BaseWindow): boolean {
  if (window.isDestroyed()) return false;
  if (typeof window.isVisible === "function" && !window.isVisible()) return false;
  if (typeof window.isMinimized === "function" && window.isMinimized()) return false;
  return typeof window.isFocused === "function" && window.isFocused();
}
