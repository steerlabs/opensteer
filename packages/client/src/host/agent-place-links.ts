import {
  requestOrigin,
  sameOwner,
  tabWorkOwner,
  type AgentConnectionId,
  type AgentLivePlace,
  type Tab,
  type TabId,
  type ThreadId,
  type WorkOwner,
} from "@opensteer/core";
import type { HostSnapshot } from "./client.js";

/*
 * Where a link the person clicks goes: from a task or a connected agent to the place it is
 * working, and from a Request to the page it is about. Nothing here moves the person's tab by
 * itself; only their click on such a link does.
 */

/** One page tab, by its stable ID. */
export interface BrowserTabDestination {
  readonly tabId: TabId;
}

const holds = (tab: Tab, owner: WorkOwner) =>
  tab.usedBy.some((holder) => sameOwner(tabWorkOwner(holder), owner));

/**
 * Where Watch opens for a connected agent at work: the tab the Home says it works in, while that
 * tab is a page this app can show (else the page it holds that its work took up last); a phone
 * it works on, by that phone's tab. A Mac it works on has no tab: Watch shows the app it holds
 * there (`ownerComputerSessions`), so this is null.
 */
export function agentWatchTab(
  source: Pick<HostSnapshot, "tabs">,
  connectionId: AgentConnectionId,
  place: AgentLivePlace | null,
): BrowserTabDestination | null {
  const owner: WorkOwner = { kind: "agent", connectionId };
  if (place === null) return workPage(source, owner);
  if (place.kind === "computer") {
    for (const tab of source.tabs.rows.values())
      if (
        tab.kind === "phone" &&
        tab.state !== "unavailable" &&
        tab.computer.computerId === place.computerId
      )
        return { tabId: tab.tabId };
    return null;
  }
  const tab = source.tabs.get(place.tabId);
  return tab?.kind === "page" && tab.state !== "unavailable"
    ? { tabId: tab.tabId }
    : workPage(source, owner);
}

/**
 * The page tab a task or a connected agent holds, for Watch when the Home names no tab it is
 * working in, and for its badge: of the pages it holds that can be shown now, the one its work
 * took up last (the holder's `since`: a script's bind of it, a Run's last action in it). A holder
 * with no time comes after any with one; then the row that changed last. Holding is the Host's
 * word.
 */
export function workPage(
  source: Pick<HostSnapshot, "tabs">,
  owner: WorkOwner,
): BrowserTabDestination | null {
  let best: { readonly tab: Tab; readonly since: string } | null = null;
  for (const tab of source.tabs.rows.values()) {
    if (tab.kind !== "page" || tab.state === "unavailable") continue;
    const holder = tab.usedBy.find((entry) => sameOwner(tabWorkOwner(entry), owner));
    if (!holder) continue;
    const since = holder.since ?? "";
    if (
      best === null ||
      since > best.since ||
      (since === best.since && tab.updatedAt > best.tab.updatedAt)
    )
      best = { tab, since };
  }
  return best && { tabId: best.tab.tabId };
}

/**
 * The page a Request is about, or null: the tab the Request names, while the tab list still
 * holds it; when it names none, the page of the task or agent that asks, only while it holds
 * exactly one. Never the most recent of several, which may be another site altogether. The
 * Home's own asks are about no page.
 */
export function requestPageTab(
  source: Pick<HostSnapshot, "tabs">,
  request: {
    readonly originatingThreadId: ThreadId | null;
    readonly originatingConnectionId?: AgentConnectionId | null | undefined;
    readonly payload: { readonly kind: string; readonly tabId?: string | undefined };
  },
): BrowserTabDestination | null {
  const named = request.payload.kind === "browser.sign-in" ? request.payload.tabId : undefined;
  if (named !== undefined) {
    const tab = source.tabs.get(named);
    return tab?.kind === "page" ? { tabId: tab.tabId } : null;
  }
  const origin = requestOrigin(request);
  if (origin.kind === "home") return null;
  let only: TabId | null = null;
  for (const tab of source.tabs.rows.values()) {
    if (tab.kind !== "page" || !holds(tab, origin)) continue;
    if (only !== null) return null;
    only = tab.tabId;
  }
  return only === null ? null : { tabId: only };
}
