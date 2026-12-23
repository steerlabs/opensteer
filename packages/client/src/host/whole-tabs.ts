import type { PersonalResourceData } from "@opensteer/protocol/resources";

export type WholeTabs = Extract<PersonalResourceData, { readonly tabs: unknown }>;

/**
 * Every tab the Host has, from one read of them: all its pages or, where `changes` says so, only
 * what changed since the tabs held then. Whatever takes tabs in is given the whole list either way,
 * the same and in the same order as the Host would have sent, by ID, and a tab that did not change
 * is the very row it was.
 */
export function wholeTabs(
  pages: readonly PersonalResourceData[],
  changes?: { readonly since: WholeTabs; readonly removed: readonly string[] },
): WholeTabs {
  const rows = new Map<string, WholeTabs["tabs"]["tabs"][number]>(
    changes?.since.tabs.tabs.map((tab) => [tab.tabId, tab]),
  );
  const sessions = new Map(Object.entries(changes?.since.pageSessions ?? {}));
  for (const tabId of changes?.removed ?? []) {
    rows.delete(tabId);
    sessions.delete(tabId);
  }
  let added = false;
  let complete = false;
  for (const page of pages) {
    if (page.kind !== "tab") continue;
    for (const tab of page.tabs.tabs) {
      added ||= !rows.has(tab.tabId);
      rows.set(tab.tabId, tab);
      sessions.delete(tab.tabId);
    }
    for (const [tabId, sessionId] of Object.entries(page.pageSessions ?? {}))
      sessions.set(tabId, sessionId);
    // Each page says whether the rows end with it; the last one speaks for the whole read.
    complete = page.tabs.complete;
  }
  const tabs = [...rows.values()];
  if (changes && added) tabs.sort((a, b) => (a.tabId < b.tabId ? -1 : 1));
  return {
    kind: "tab",
    tabs: { tabs, layout: { revision: 0, items: [] }, complete },
    pageSessions: Object.fromEntries(sessions),
  };
}
