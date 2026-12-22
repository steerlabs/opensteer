import type { BrowserTabSummary, HostSnapshot } from "@opensteer/client/host";
import {
  browserPagePart,
  pageSiteLabel,
  browserTabTitle,
  type BrowserSessionSummary,
} from "@opensteer/client/host";
import {
  TabIdSchema,
  type BrowserPageContentPart,
  type BrowserProfileId,
  type Tab,
  type TabId,
  type WorkOwner,
} from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";

/**
 * The tab screen's route: exactly one tab, by its tabId, whatever kind it is.
 * The route is this device's selection, so a link names exactly what it opens
 * and never a viewing lease, a browser session or a window number, which come
 * and go under the same tab. The stack determines where Back goes even when
 * a selection from the tab sheet changes the tab in place.
 */
export type TabRoute = {
  readonly deploymentId: string;
  readonly tabId: TabId;
  /** A cold launch must confirm the reader and saved page before mounting a viewer. */
  readonly resume?: { readonly userId: string; readonly profileId: BrowserProfileId } | undefined;
  /** The conversation it was opened from, when it was. */
  readonly threadId?: string;
  /** Choosing from Tabs in place leaves no grid in the stack to identify this as browsing. */
  readonly selectedFromTabs?: true;
  /** Where the page's own search sends this tab, handed back as search closes; let go once sent. */
  readonly goTo?: { readonly typed: boolean; readonly url: string } | undefined;
  /** The pages a popup the person's input opened came from, the last to return to as it ends. */
  readonly popupOf?: readonly TabId[] | undefined;
  /**
   * What the person chose in a sheet over this tab (who is in it, or its tabs), handed back as
   * the sheet closes so the tab acts on it as its own bar would; cleared once acted on.
   */
  readonly chosen?: PlaceChoice | undefined;
  /**
   * How it arrives when that is not a push: a pin's tab fades in over the grid; one opened from
   * its card, or from search, is put under what fills the screen then, the card grown to its size
   * (`tab-zoom.tsx`) or search as it fades. Let go once it has arrived, so it leaves as any tab does.
   */
  readonly arrival?: "new-tab" | "card" | undefined;
};

/** A choice made in a sheet over a tab: ask about it, or open one agent's task. */
export type PlaceChoice =
  | { readonly kind: "ask" }
  /** A task opens its conversation; a connected agent its own view. */
  | { readonly kind: "agent"; readonly owner: WorkOwner };

export function tabRoute(deploymentId: string, tabId: TabId, threadId?: string): TabRoute {
  return { deploymentId, tabId, ...(threadId === undefined ? {} : { threadId }) };
}

/** Another tab in a page's place, with nothing left over from the one before it. */
export function shownTabParams(tabId: TabId) {
  return { goTo: undefined, popupOf: undefined, tabId } satisfies Partial<TabRoute>;
}

/** A popup's way back: the last page it came through that is still open, or null. */
export function openerParams(
  popupOf: TabRoute["popupOf"],
  tabs: Pick<HostSnapshot["tabs"], "get">,
) {
  const openers = (popupOf ?? []).filter((id) => tabs.get(id) !== undefined);
  const tabId = openers.pop();
  if (tabId === undefined) return null;
  return {
    ...shownTabParams(tabId),
    popupOf: openers.length === 0 ? undefined : openers,
  } satisfies Partial<TabRoute>;
}

/** The tab sheet, and a search over it, change the page under them in place. */
export function selectedTabParams(tabId: TabId) {
  return { ...shownTabParams(tabId), selectedFromTabs: true } satisfies Partial<TabRoute>;
}

/**
 * Only a page in a saved profile may be selected automatically on a cold launch. A computer that is
 * offline costs nobody their place: it comes back, and until this phone connects it is one itself.
 */
export function resumableProfile(tab: Tab | undefined): BrowserProfileId | undefined {
  return tab?.kind === "page" &&
    (tab.state !== "unavailable" || tab.unavailableCode === "computer-offline")
    ? tab.profile?.profileId
    : undefined;
}

/** The tab a route held in the stack, or a link, names; null for anything else. */
export function paramsTabId(params: unknown): TabId | null {
  if (!isRecord(params)) return null;
  const parsed = TabIdSchema.safeParse(params["tabId"]);
  return parsed.success ? parsed.data : null;
}

/**
 * The page's host as a person says it, or null for a page with no address worth naming. It keeps a
 * port that is not the default and a scheme that is not https, as a browser's bar does, so two
 * pages on one host are never named alike (`pageSiteLabel`).
 */
export function pageSite(url: string): string | null {
  if (!/^https?:\/\//iu.test(url)) return null;
  return pageSiteLabel(url, { origin: true });
}

/**
 * The page a person is looking at, as a message includes it: the exact tab,
 * and the title and address they saw. Null for a page with no web address,
 * which there is nothing to ask about.
 */
export function viewedPage(
  session: Pick<BrowserSessionSummary, "id">,
  tab: BrowserTabSummary,
): BrowserPageContentPart | null {
  if (tab.navigationFailed || pageSite(tab.url) === null) return null;
  try {
    return browserPagePart({
      sessionId: session.id,
      tabId: tab.id,
      title: browserTabTitle(tab),
      url: tab.url,
    });
  } catch {
    // A browser the Host never named as one cannot be included.
    return null;
  }
}

/** One page, whatever its title becomes: its browser, its tab and its address. */
export function pageIdentity(page: BrowserPageContentPart): string {
  return `${page.sessionId}\u0000${page.tabId}\u0000${page.url}`;
}
