import { isTabPinned, pinTabInput, tabGroupOf } from "@opensteer/client/host";
import type { Tab, TabGroup, TabId, TabKind, TabLayout } from "@opensteer/core";
import type { TabOrganizeInput } from "@opensteer/protocol";
import type { SFSymbolName } from "../ui/symbol.js";
import { tabSiteLabel } from "../browser/site-label.js";

/**
 * Moves one tab to just before another, to stand as that one does: pinned among the pins, in its
 * group, or out of every group.
 */
export function moveBefore(layout: TabLayout, tabId: TabId, anchorId: TabId): TabOrganizeInput {
  if (isTabPinned(layout, anchorId)) return pinTabInput(tabId, anchorId);
  const group = tabGroupOf(layout, anchorId);
  return {
    beforeTabId: anchorId,
    group: group === null ? null : { groupId: group.groupId },
    tabIds: [tabId],
    // Said only where it changes something: a Home from before pins knows no such word.
    ...(isTabPinned(layout, tabId) ? { pinned: false } : {}),
  };
}

/** The whole group as one block before an outside entry, its members in their order. */
export function moveGroupBefore(group: TabGroup, anchorId: TabId): TabOrganizeInput | null {
  if (group.tabIds.length === 0 || group.tabIds.includes(anchorId)) return null;
  return {
    beforeTabId: anchorId,
    group: { groupId: group.groupId },
    tabIds: [...group.tabIds],
  };
}

/**
 * How many tabs a list of the strip shows: every tab in the Host's layout, or those of them a
 * filter keeps. A tab with a row but no place in the layout yet is not in the list, so it is not
 * counted, whichever tab the list is opened over. A collapsed group's tabs are in the list,
 * folded under its head, and count.
 */
export function listedTabCount(
  ordered: readonly TabId[],
  matches: ReadonlySet<string> | null,
): number {
  return matches === null ? ordered.length : ordered.filter((tabId) => matches.has(tabId)).length;
}

export const tabKindGlyph: Record<TabKind, SFSymbolName> = {
  plugin: "square.grid.2x2",
  page: "globe",
  phone: "smartphone",
  window: "rectangle.on.rectangle",
};

export const tabKindNoun: Record<TabKind, string> = {
  plugin: "App",
  page: "Tab",
  phone: "Phone",
  window: "Window",
};

/**
 * What a tab is: its site, its Mac app, a phone or an app. It leads the line under a tab's title
 * and stands for a title the tab does not have.
 */
function tabWhat(tab: Tab): string {
  if (tab.kind === "page") return tabSiteLabel(tab.url ?? null) ?? "Page";
  if (tab.kind === "window") return tab.appName ?? "Window";
  return tabKindNoun[tab.kind];
}

/**
 * The line under a tab's title: what it is, the profile it browses as when
 * the list mixes profiles, the computer when the list spans several, and why
 * it cannot open when it cannot.
 */
export function tabDetail(
  tab: Tab,
  options: { readonly showProfile: boolean; readonly showComputer: boolean },
): readonly string[] {
  return [
    tabWhat(tab),
    options.showProfile && tab.kind === "page" ? (tab.profile?.name ?? "Guest") : null,
    options.showComputer ? tab.computer.name : null,
    tab.state === "unavailable" ? (tab.unavailableReason ?? "Unavailable") : null,
  ].filter((part): part is string => part !== null && part !== "");
}

/** Whether rows should say which profile and which computer they belong to. */
export function tabListSpans(tabs: Iterable<Tab>): {
  readonly showComputer: boolean;
  readonly showProfile: boolean;
} {
  const computers = new Set<string>();
  const profiles = new Set<string>();
  for (const tab of tabs) {
    computers.add(tab.computer.computerId);
    if (tab.kind === "page") profiles.add(tab.profile?.profileId ?? "guest");
  }
  return { showComputer: computers.size > 1, showProfile: profiles.size > 1 };
}

export function tabTitle(tab: Tab): string {
  const title = tab.title.trim() || tabWhat(tab);
  return title;
}
