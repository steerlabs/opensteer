import type { StartPageResult } from "@opensteer/client/host";

/** Results under one quiet heading. */
export interface SearchSection {
  readonly title: string;
  readonly rows: readonly StartPageResult[];
}

/** As many as Safari offers, so history and tabs begin on the same screen. */
const mostSuggestions = 4;
/** History beside suggestions, and when it is all there is. */
const fewPages = 3;
const mostRows = 8;

/**
 * Ranked results as search draws them: what was typed first, with Google's suggestions under it,
 * then history, open tabs, and apps. Opened from Tabs, the open tabs come before the suggestions.
 */
export function searchSections(
  results: readonly StartPageResult[],
  options: { readonly suggests: boolean; readonly tabsFirst: boolean },
): readonly SearchSection[] {
  const of = (...kinds: readonly StartPageResult["kind"][]) =>
    results.filter((row) => kinds.includes(row.kind));
  const [typed, ...suggested] = of("address", "search");
  const suggestions = suggested.slice(0, mostSuggestions);
  const suggestTitle = "Google Suggestions";
  const first = {
    title:
      typed?.kind === "address"
        ? "Website"
        : options.suggests && !options.tabsFirst
          ? suggestTitle
          : "Google Search",
    rows: typed === undefined ? [] : [typed],
  };
  const tabs = { title: "Open Tabs", rows: of("tab").slice(0, mostRows) };
  const history = {
    title: "History",
    rows: of("recent").slice(0, suggestions.length > 0 ? fewPages : mostRows),
  };
  const sections = [
    ...(options.tabsFirst
      ? [first, tabs, { title: suggestTitle, rows: suggestions }, history]
      : [{ ...first, rows: [...first.rows, ...suggestions] }, history, tabs]),
    { title: "Apps", rows: of("app", "phone").slice(0, mostRows) },
  ];
  return sections.filter(({ rows }) => rows.length > 0);
}
