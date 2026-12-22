import {
  PageOpenUrlSchema,
  guestTabPinWords,
  listHead,
  pinnedTabIds,
  pinnedTabsFullWords,
  pinnedTabsMax,
  type RunnerId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import type { PlaceOccupant, TabOrganizeInput } from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import type { TaskTone } from "./task-list.js";

type PinHost = { readonly tabPinsAvailable?: boolean | undefined };

/**
 * Whether the person may pin this tab, or unpin it: their Opensteer keeps pins (an older one
 * refuses them), and the tab is not a Guest one, which keeps nothing once it closes.
 */
export function tabTakesPin(host: PinHost, tab: Pick<Tab, "kind" | "profile"> | undefined) {
  return host.tabPinsAvailable === true && tab !== undefined && !isGuestTab(tab);
}

export function isGuestTab(tab: Pick<Tab, "kind" | "profile">): boolean {
  return tab.kind === "page" && tab.profile === null;
}

export function isTabPinned(layout: TabLayout, tabId: string): boolean {
  return pinnedTabIds(layout).includes(tabId as TabId);
}

/**
 * Why the person cannot pin this tab now, in words for them, or null. Asked before the Home is,
 * which decides the same: another device may have pinned the last place meanwhile.
 */
export function pinRefusal(
  layout: TabLayout,
  tab: Pick<Tab, "tabId" | "kind" | "profile">,
): string | null {
  const pinned = pinnedTabIds(layout);
  if (pinned.includes(tab.tabId)) return null;
  if (isGuestTab(tab)) return guestTabPinWords;
  return pinned.length >= pinnedTabsMax ? pinnedTabsFullWords : null;
}

/** Pins a tab, or moves a pin: before another pin, or last. */
export function pinTabInput(tabId: TabId, before: TabId | null = null): TabOrganizeInput {
  return {
    tabIds: [tabId],
    group: null,
    pinned: true,
    ...(before === null ? {} : { beforeTabId: before }),
  };
}

/** Unpins a tab to the top of the list or its foot: the end the pins stand beside, still in view. */
export function unpinTabInput(
  layout: TabLayout,
  tabId: TabId,
  to: "top" | "foot",
): TabOrganizeInput {
  const before = to === "top" ? listHead(layout) : undefined;
  return {
    tabIds: [tabId],
    group: null,
    pinned: false,
    ...(before === undefined ? {} : { beforeTabId: before }),
  };
}

/**
 * A page this device holds has ended by itself. A pinned tab outlives it: the tab stays where it
 * is, asleep, and loads its address again when it is next opened. False for any other tab, which
 * closes with its page.
 */
export function keepPinnedTab(
  client: Pick<HostClient, "getSnapshot" | "syncLocalTabs">,
  runnerId: RunnerId,
  tabId: TabId,
): boolean {
  const { tabs } = client.getSnapshot();
  const tab = tabs.get(tabId);
  if (!tab || !tabs.strip.pinned.includes(tabId)) return false;
  const url = PageOpenUrlSchema.safeParse(tab.url).data ?? "about:blank";
  const profileId = tab.profile?.profileId ?? null;
  tabs.releaseLocalTab(tabId);
  // Told with nothing of a page in it, the Home stops counting this device as showing one. Unheard,
  // as while offline, the tab still opens: only its being asleep goes unsaid until then.
  void client
    .syncLocalTabs({ runnerId, tabs: [{ tabId, profileId, url, title: tab.title }] })
    .catch(() => undefined);
  return true;
}

/** What a pin says of the agents in it, having no room to name them. */
export type PinState = "needs-you" | "working" | null;

/** One of them waiting for the person comes first; otherwise, whether one is at work there. */
export function pinState(
  occupants: readonly PlaceOccupant[],
  toneOf: (threadId: string) => TaskTone | undefined,
): PinState {
  if (
    occupants.some(({ owner }) => owner.kind === "task" && toneOf(owner.threadId) === "needs-you")
  )
    return "needs-you";
  return occupants.some(({ acting }) => acting) ? "working" : null;
}
