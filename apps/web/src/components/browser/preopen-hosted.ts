import { hostedIdentity, workspaceBrowsers, type HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";

/**
 * Whether a pointer event is a committed unmodified primary press (never hover,
 * right/middle click, or modifier-click).
 */
export function isCommittedPrimaryPress(event: {
  readonly button: number;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

/**
 * Warm the interactive admission ticket for a hosted browser tab that is already
 * open/running. Never wakes a sleeping, unavailable, or missing browser by guess.
 */
export function preopenHostedTab(hostClient: HostClient, tabId: string | null | undefined) {
  if (!tabId || !hostedIdentity(tabId)) return;
  const tab = hostClient.getSnapshot().tabs.get(tabId as TabId);
  if (!tab || tab.state !== "open") return;
  const hosted = workspaceBrowsers(hostClient).forTab(tabId).hosted;
  if (!hosted || hosted.placement.missing) return;
  hosted.preopen();
}
