import type { StartPageResult } from "@opensteer/client/host";
import { expect, it } from "vitest";
import { searchSections } from "./search-sections.js";

const rows = (kind: StartPageResult["kind"], count: number) =>
  Array.from({ length: count }, (_, at) => ({ key: `${kind}-${at}`, kind }) as StartPageResult);
const drawn = (results: readonly StartPageResult[], suggests = true, tabsFirst = false) =>
  searchSections(results, { suggests, tabsFirst }).map(({ rows: found, title }) => [
    title,
    found.length,
  ]);

it("keeps a few of each, history shortest beside suggestions", () => {
  const found = [
    ...rows("search", 9),
    ...rows("recent", 20),
    ...rows("tab", 20),
    ...rows("app", 2),
    ...rows("phone", 1),
  ];
  expect(drawn(found)).toEqual([
    ["Google Suggestions", 5],
    ["History", 3],
    ["Open Tabs", 8],
    ["Apps", 3],
  ]);
  expect(drawn(found, true, true)).toEqual([
    ["Google Search", 1],
    ["Open Tabs", 8],
    ["Google Suggestions", 4],
    ["History", 3],
    ["Apps", 3],
  ]);
});

it("names a search with no suggestions and an address for what they are, and draws no empty heading", () => {
  expect(drawn([...rows("search", 1), ...rows("recent", 20)], false)).toEqual([
    ["Google Search", 1],
    ["History", 8],
  ]);
  expect(drawn(rows("address", 1))).toEqual([["Website", 1]]);
  // Without a browser there is nothing to search or go to.
  expect(drawn(rows("tab", 1))).toEqual([["Open Tabs", 1]]);
});
