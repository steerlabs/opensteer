import type { HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";

/** Which tab opened each popup this phone followed, for each Home, kept while the app runs. */
const openers = new WeakMap<HostClient, Map<TabId, TabId>>();

export function rememberOpener(hostClient: HostClient, popup: TabId, opener: TabId): void {
  const held = openers.get(hostClient) ?? new Map<TabId, TabId>();
  openers.set(hostClient, held.set(popup, opener));
}

/** The open page a popup came from, past any popup between them that has closed; null for none. */
export function openerOf(hostClient: HostClient, popup: TabId): TabId | null {
  const held = openers.get(hostClient);
  const { tabs } = hostClient.getSnapshot();
  let opener = held?.get(popup);
  while (opener !== undefined && tabs.get(opener) === undefined) opener = held?.get(opener);
  return opener ?? null;
}
