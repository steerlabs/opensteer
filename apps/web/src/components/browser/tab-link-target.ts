import {
  pageOpenTarget,
  resolveTabLinkStandIn,
  type BrowserHere,
  type HostClient,
} from "@opensteer/client/host";
import { TabTargetSchema, type TabTarget } from "@opensteer/core";

/**
 * A link inside a tab stays in that tab's browser. The Host takes no new tab in the profile an AI
 * engine signs in with, nor in one that is gone, so a link there opens as a new tab here would.
 */
export function tabLinkTarget(
  hostClient: HostClient,
  here: BrowserHere,
  tab: { readonly profileId: string | undefined; readonly computerId: string | undefined },
  url: string,
): TabTarget {
  const { computerId, profileId } = tab;
  if (!profileId) return TabTargetSchema.parse({ kind: "page", url, guest: true, computerId });
  const snapshot = hostClient.getSnapshot();
  const standIn = resolveTabLinkStandIn({
    snapshot,
    here,
    preference: hostClient.browserPreferences.browserChoice,
    tabProfileId: profileId,
  });
  return standIn
    ? pageOpenTarget(standIn, url, snapshot.machines)
    : TabTargetSchema.parse({ kind: "page", url, profileId });
}
