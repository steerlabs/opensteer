/** A tab's title, falling back to its host while the page has not named itself. */
export function browserTabTitle(tab: { readonly title: string; readonly url: string }): string {
  if (tab.title) return tab.title;
  if (!tab.url || tab.url === "about:blank") return "New tab";
  try {
    return new URL(tab.url).hostname || tab.url;
  } catch {
    return tab.url;
  }
}
