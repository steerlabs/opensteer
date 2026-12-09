import type { ViewerClipboardBridge } from "@opensteer/client/editing";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";

declare global {
  interface Window {
    readonly opensteerDesktop?: OpensteerDesktopBridge & Partial<ViewerClipboardBridge>;
  }
}

/**
 * The desktop app's bridge, or null in a browser. It is the same bridge whether this page is
 * Opensteer's own build or one the Home published, so nothing here asks which it is.
 */
export function desktopBridge(): (OpensteerDesktopBridge & Partial<ViewerClipboardBridge>) | null {
  if (typeof window === "undefined") return null;
  return window.opensteerDesktop ?? null;
}
