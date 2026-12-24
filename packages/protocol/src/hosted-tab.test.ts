import { expect, it } from "vitest";
import { hostedIdentity, hostedTabId } from "./hosted-tab.js";

/** As in every released app that knows cloud browsers, up to 0.2.97. */
function releasedIdentity(tabId: string) {
  const prefix = "hbt:";
  if (!tabId.startsWith(prefix)) return null;
  const separator = tabId.indexOf(":", prefix.length);
  if (separator <= prefix.length || separator === tabId.length - 1) return null;
  return { browserId: tabId.slice(prefix.length, separator), id: tabId.slice(separator + 1) };
}

it("names a page of the main browser as ever, and reads both kinds back", () => {
  expect(hostedTabId("one", "page:1")).toBe("hbt:one:page:1");
  for (const browserId of ["one", "x-two"])
    expect(hostedIdentity(hostedTabId(browserId, "page:1"))).toEqual({ browserId, id: "page:1" });
  for (const other of [undefined, "", "hbt:", "hbt:one:", "hbt::x-two:", "hbt::", "tab"])
    expect(hostedIdentity(other)).toBeNull();
});

it("names a further browser's page so that a released app does not take it for the main one's", () => {
  expect(releasedIdentity(hostedTabId("one", "page"))).toEqual({ browserId: "one", id: "page" });
  expect(releasedIdentity(hostedTabId("x-two", "page"))).toBeNull();
});
