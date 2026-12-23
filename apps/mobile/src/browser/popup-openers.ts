import type { HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";

interface Opened {
  readonly opener: TabId;
  /** The page opened it by itself, as a sign-in window. Else the person did, from a link's menu. */
  readonly popup: boolean;
}

/** Which tab each tab opened from a page came from, for each Home, kept while the app runs. */
const opened = new WeakMap<HostClient, Map<TabId, Opened>>();

export function rememberOpener(
  hostClient: HostClient,
  tab: TabId,
  opener: TabId,
  { popup = true } = {},
): void {
  const held = opened.get(hostClient) ?? new Map<TabId, Opened>();
  opened.set(hostClient, held.set(tab, { opener, popup }));
}

/** The open page a tab came from, past any tab between them that has closed; null for none. */
export function openerOf(hostClient: HostClient, tab: TabId): TabId | null {
  const held = opened.get(hostClient);
  const { tabs } = hostClient.getSnapshot();
  let opener = held?.get(tab)?.opener;
  while (opener !== undefined && tabs.get(opener) === undefined) opener = held?.get(opener)?.opener;
  return opener ?? null;
}

/** Whether a page opened this tab by itself, and is still there. */
export const isPopup = (hostClient: HostClient, tab: TabId): boolean =>
  opened.get(hostClient)?.get(tab)?.popup === true && openerOf(hostClient, tab) !== null;
