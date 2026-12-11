import type { HostClient } from "@opensteer/client/host";
import { useTabStrip } from "@opensteer/client/react";
import { tabWorkOwner } from "@opensteer/core";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { listedTabCount, tabListSpans } from "./tab-entries.js";

/** Whether rows name profiles and computers; changes only when the answer does. */
export function useTabListSpans(hostClient: HostClient): {
  readonly showComputer: boolean;
  readonly showProfile: boolean;
} {
  const tabs = hostClient.getSnapshot().tabs;
  const read = () => {
    const spans = tabListSpans(tabs.rows.values());
    return (Number(spans.showComputer) << 1) | Number(spans.showProfile);
  };
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const bits = useSyncExternalStore(subscribe, read, read);
  return { showComputer: (bits & 2) !== 0, showProfile: (bits & 1) !== 0 };
}

/**
 * The tabs a conversation uses, with `tabId`, the one the list is opened over; null while not
 * narrowing (`threadId` null). A string key, so only a change in who matches redraws.
 */
export function useTaskTabs(
  hostClient: HostClient,
  threadId: string | null,
  tabId: string,
): ReadonlySet<string> | null {
  const tabs = hostClient.getSnapshot().tabs;
  const read = () =>
    threadId === null
      ? null
      : [...tabs.rows.values()]
          .filter(
            (tab) =>
              tab.tabId === tabId ||
              tab.usedBy.some((holder) => {
                const owner = tabWorkOwner(holder);
                return owner.kind === "task" && owner.threadId === threadId;
              }),
          )
          .map((tab) => tab.tabId)
          .join("\n");
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const key = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => (key === null ? null : new Set(key.split("\n"))), [key]);
}

/**
 * How many tabs the list over `tabId` shows (`listedTabCount`): the conversation's own
 * (`useTaskTabs`) when it was opened from one, every tab otherwise. The sheet's title says this
 * number for the scope it shows, and a tab's Tabs button, drawn and spoken, for the scope it
 * opens on.
 */
export function useListedTabCount(
  hostClient: HostClient,
  threadId: string | null,
  tabId: string,
): number {
  const matches = useTaskTabs(hostClient, threadId, tabId);
  const { ordered } = useTabStrip(hostClient);
  return useMemo(() => listedTabCount(ordered, matches), [matches, ordered]);
}
