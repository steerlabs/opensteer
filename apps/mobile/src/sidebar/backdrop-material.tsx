import type { ReactNode } from "react";

/**
 * Where the system has no blurring material this app can draw without a native change — Android
 * among them, whose blur is the screen's own filter instead (`useSidebarStageStyle`) — there is
 * none, and the backdrop's dim goes deeper on its own.
 */
export const backdropMaterialAvailable = false;

export function BackdropMaterial(): ReactNode {
  return null;
}
