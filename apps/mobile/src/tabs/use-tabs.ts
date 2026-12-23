import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useTabStrip } from "@opensteer/client/react";
import { tabWorkOwner, type Tab } from "@opensteer/core";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { listedTabCount, tabListSpans } from "./tab-entries.js";

const spanResults = [
  { showComputer: false, showProfile: false },
  { showComputer: false, showProfile: true },
  { showComputer: true, showProfile: false },
  { showComputer: true, showProfile: true },
] as const;

function* stripTabs(tabs: HostSnapshot["tabs"]): Iterable<Tab> {
  for (const id of tabs.strip.ordered) {
    const tab = tabs.get(id);
    if (tab !== undefined) yield tab;
  }
}

/** Whether rows name profiles and computers; changes only when the answer does. */
export function useTabListSpans(hostClient: HostClient): {
  readonly showComputer: boolean;
  readonly showProfile: boolean;
} {
  const tabs = hostClient.getSnapshot().tabs;
  const read = useCallback(() => {
    const spans = tabListSpans(stripTabs(tabs));
    return (Number(spans.showComputer) << 1) | Number(spans.showProfile);
  }, [tabs]);
  const subscribe = useCallback(
    (listener: () => void) => tabs.subscribeStructure(listener),
    [tabs],
  );
  const bits = useSyncExternalStore(subscribe, read, read);
  return spanResults[bits]!;
}

/**
 * The tabs a conversation uses, including the tab beneath a browser sheet when present.
 * A string key lets the grid update only when membership changes.
 */
export function useTaskTabs(
  hostClient: HostClient,
  threadId: string | null,
  tabId?: string,
): ReadonlySet<string> | null {
  const tabs = hostClient.getSnapshot().tabs;
  // A row can arrive before its place in the layout. Only scope to tabs the grid can draw.
  const read = () =>
    threadId === null
      ? null
      : tabs.strip.ordered
          .filter(
            (id) =>
              id === tabId ||
              tabs.get(id)?.usedBy.some((holder) => {
                const owner = tabWorkOwner(holder);
                return owner.kind === "task" && owner.threadId === threadId;
              }),
          )
          .join("\n");
  const subscribe = useCallback(
    (listener: () => void) => (threadId === null ? () => {} : tabs.subscribe(listener)),
    [tabs, threadId],
  );
  const key = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => (key ? new Set(key.split("\n")) : null), [key]);
}

/** Whether this phone holds a list of tabs, even one with none, re-rendering when that changes. */
export function useTabsHeld(hostClient: HostClient): boolean {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback(
    (fn: () => void) => {
      const a = tabs.subscribe(fn);
      const b = tabs.deviceTabs?.subscribe(fn);
      return () => (a(), b?.());
    },
    [tabs],
  );
  const read = useCallback(
    () => tabs.rows.size > 0 || tabs.complete || tabs.deviceTabs?.hasHomeList === true,
    [tabs],
  );
  return useSyncExternalStore(subscribe, read, read);
}

/** Start with this task's tabs when it has any. An empty scope always gives way to All. */
export function useTaskTabScope(hostClient: HostClient, threadId: string | null, tabId?: string) {
  const ids = useTaskTabs(hostClient, threadId, tabId);
  const [only, setOnly] = useState(true);
  const task = useMemo(() => (ids === null ? null : { onChange: setOnly, only }), [ids, only]);
  return { matches: only ? ids : null, task };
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
  return useMatchingTabCount(hostClient, useTaskTabs(hostClient, threadId, tabId));
}

export function useMatchingTabCount(
  hostClient: HostClient,
  matches: ReadonlySet<string> | null,
): number {
  const { ordered } = useTabStrip(hostClient);
  return useMemo(() => listedTabCount(ordered, matches), [matches, ordered]);
}
