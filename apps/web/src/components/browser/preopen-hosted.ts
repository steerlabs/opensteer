import {
  hostedIdentity,
  hostedPlaces,
  workspaceBrowsers,
  type HostClient,
} from "@opensteer/client/host";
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

/** As in a browser, a press on the tab of the cloud page in front leaves the keyboard where it is. */
export function keepKeyboardOnPress(
  event: { readonly button: number; preventDefault(): void },
  frontTab: string,
) {
  if (event.button === 0 && hostedIdentity(frontTab)) event.preventDefault();
}

/**
 * Warm the interactive admission ticket for a hosted browser tab that is already
 * open/running. Never wakes a sleeping, unavailable, or missing browser by guess.
 */
export function preopenHostedTab(hostClient: HostClient, tabId: string | null | undefined) {
  const binding = tabId ? hostedIdentity(tabId) : undefined;
  if (!tabId || !binding) return;
  const snapshot = hostClient.getSnapshot();
  if (snapshot.tabs.get(tabId as TabId)?.state !== "open") return;
  // The controller keeps the placement it was made with. Only the list says what is missing now.
  const place = hostedPlaces(snapshot.browserPlacements).find(
    (row) => row.browserId === binding.browserId,
  );
  if (!place || place.missing) return;
  workspaceBrowsers(hostClient).forTab(tabId).hosted?.preopen();
}
