import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useHostSelector, useTabsRevision } from "@opensteer/client/react";
import { useMemo } from "react";

/**
 * The tab list and profiles places are named from, as one value that changes with any tab row, so
 * a place shows its tab's current title.
 */
export function useTabSource(
  hostClient: HostClient,
): Pick<HostSnapshot, "tabs" | "browserProfiles"> {
  const revision = useTabsRevision(hostClient);
  const profiles = useHostSelector(hostClient, selectProfiles);
  return useMemo(
    () => ({ browserProfiles: profiles, tabs: hostClient.getSnapshot().tabs }),
    // A new revision is a new value: a place reads the rows it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostClient, profiles, revision],
  );
}
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
