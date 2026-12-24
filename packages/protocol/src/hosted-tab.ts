import { furtherBrowserMark } from "@opensteer/control-plane-protocol/browser-exit";
import { TabIdSchema, type TabId } from "@opensteer/core";

/**
 * The tab that is this page of this cloud browser.
 *
 * Apps up to 0.2.97 take any `hbt:<browser>:<page>` for a page of the computer's main browser: a
 * sleeping one they would open there, in another profile. So the pages of a further browser are
 * called `hbt::<browser>:<page>`. Such an app does not know them as cloud pages. It says that the
 * tab could not open, and opens nothing else.
 */
export function hostedTabId(browserId: string, page: string): TabId {
  const prefix = browserId.startsWith(furtherBrowserMark) ? "hbt::" : "hbt:";
  return TabIdSchema.parse(prefix + browserId + ":" + page);
}

/** The cloud browser and the page a tab is, or null for any other tab. A page's ID may hold colons. */
export function hostedIdentity(tabId: string | undefined) {
  const match = /^hbt::?([^:]+):(.+)$/su.exec(tabId ?? "");
  return match ? { browserId: match[1]!, id: match[2]! } : null;
}
