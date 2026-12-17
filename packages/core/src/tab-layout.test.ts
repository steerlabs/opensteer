import { describe, expect, it } from "vitest";
import {
  ClosedPositionSchema,
  OpensteerError,
  TabLayoutSchema,
  TabLayoutViewSchema,
  createId,
  listHead,
  organizedTabs,
  pinnedTabIds,
  pinnedTabsMax,
  pinsLead,
  tabGroupOf,
  tabLayoutIds,
  tabPosition,
  withOpenedTab,
  withTab,
  withTabAfter,
  withoutTabs,
  type TabArrangement,
  type TabId,
  type TabLayoutItem,
} from "./index.js";

const names = new Map<string, TabId>();
/** A tab ID named by one letter, the same for the same letter. */
function tab(name: string): TabId {
  const id = names.get(name) ?? createId("tab");
  names.set(name, id);
  return id;
}
const groupId = createId("tabGroup");
const other = createId("tabGroup");

/** A layout in shorthand: `*a` is pinned, `b` is in the list, `[cd]` is a group and `<e>` another. */
function layout(words: string): TabLayoutItem[] {
  return words
    .split(" ")
    .filter(Boolean)
    .map((word): TabLayoutItem => {
      if (word.startsWith("*")) return { kind: "tab", tabId: tab(word.slice(1)), pinned: true };
      if (!"[<".includes(word[0]!)) return { kind: "tab", tabId: tab(word) };
      return {
        kind: "group",
        group: {
          groupId: word.startsWith("[") ? groupId : other,
          name: "Trip",
          color: "blue",
          collapsed: false,
          tabIds: word.slice(1, -1).split("").map(tab),
        },
      };
    });
}
function words(items: readonly TabLayoutItem[]): string {
  const name = (id: TabId) => [...names].find(([, value]) => value === id)![0];
  return items
    .map((item) => {
      if (item.kind === "tab") return `${item.pinned ? "*" : ""}${name(item.tabId)}`;
      const inside = item.group.tabIds.map(name).join("");
      return item.group.groupId === other ? `<${inside}>` : `[${inside}]`;
    })
    .join(" ");
}
function moved(
  from: string,
  tabs: string,
  to: Omit<Partial<TabArrangement>, "tabIds" | "beforeTabId"> & { readonly before?: string } = {},
): string {
  const items = layout(from);
  const untouched = structuredClone(items);
  const { before, ...rest } = to;
  const result = organizedTabs(
    items,
    {
      tabIds: [...tabs].map(tab),
      group: null,
      ...(before ? { beforeTabId: tab(before) } : {}),
      ...rest,
    },
    () => other,
  );
  expect(items).toEqual(untouched);
  expect(pinsLead(result)).toBe(true);
  TabLayoutSchema.parse({ revision: 1, items: result });
  return words(result);
}
function refusal(act: () => unknown): string {
  try {
    act();
  } catch (error) {
    expect(error).toBeInstanceOf(OpensteerError);
    return `${(error as OpensteerError).code}: ${(error as OpensteerError).message}`;
  }
  throw new Error("It was not refused.");
}

describe("pinning", () => {
  it("puts a tab last among the pins, out of its group", () => {
    expect(moved("*a b [cd]", "b", { pinned: true })).toBe("*a *b [cd]");
    expect(moved("*a b [cd]", "c", { pinned: true })).toBe("*a *c b [d]");
    expect(moved("a b", "b", { pinned: true })).toBe("*b a");
  });

  it("places and reorders pins before another pin", () => {
    expect(moved("*a *b c", "c", { pinned: true, before: "a" })).toBe("*c *a *b");
    expect(moved("*a *b *c d", "c", { pinned: true, before: "a" })).toBe("*c *a *b d");
    // The pin it was dropped before was unpinned on another device: it is pinned all the same.
    expect(moved("*a b c", "c", { pinned: true, before: "b" })).toBe("*a *c b");
  });

  it("unpins to where it was dropped, the top or the end", () => {
    expect(moved("*a *b c d", "a", { pinned: false, before: "d" })).toBe("*b c a d");
    expect(moved("*a *b c d", "a", { pinned: false, before: "c" })).toBe("*b a c d");
    expect(moved("*a *b c d", "a", { pinned: false })).toBe("*b c d a");
    expect(moved("*a *b c", "a", { pinned: false, before: "b" })).toBe("*b a c");
    expect(moved("*a [cd] e", "a", { pinned: false, before: "c" })).toBe("a [cd] e");
    expect(listHead({ items: layout("*a *b [cd] e") })).toBe(tab("c"));
    expect(listHead({ items: layout("*a *b") })).toBeUndefined();
  });

  it("unpins a tab that joins a group, and never pins inside one", () => {
    expect(moved("*a b [cd]", "a", { group: { groupId }, before: "d" })).toBe("b [cad]");
    expect(moved("*a *b c", "bc", { group: { name: "Trip", color: "blue" } })).toBe("*a <bc>");
    expect(refusal(() => moved("a [cd]", "a", { group: { groupId }, pinned: true }))).toBe(
      "bad_request: A pinned tab cannot be in a group.",
    );
  });

  it("holds twelve and says so at the next", () => {
    const pins = "abcdefghijkl";
    expect(pins).toHaveLength(pinnedTabsMax);
    const full = [...pins].map((name) => `*${name}`).join(" ");
    expect(refusal(() => moved(`${full} y z`, "z", { pinned: true }))).toBe(
      "conflict: You can pin up to 12 tabs. Unpin one first.",
    );
    expect(
      refusal(() => moved("*a b c d e f g h i j k l m", "bcdefghijklm", { pinned: true })),
    ).toBe("conflict: You can pin up to 12 tabs. Unpin one first.");
    // Reordering twelve pins pins nothing more.
    expect(moved(`${full} z`, "l", { pinned: true, before: "a" })).toMatch(/^\*l \*a /);
  });
});

describe("an app from before pins, which never says pinned", () => {
  it("moves a pin only among pins and a tab only within the list", () => {
    expect(moved("*a *b c d", "a")).toBe("*b *a c d");
    expect(moved("*a *b c d", "a", { before: "d" })).toBe("*b *a c d");
    expect(moved("*a *b c d", "d", { before: "a" })).toBe("*a *b d c");
    expect(moved("*a *b c d", "bd", { before: "a" })).toBe("*b *a d c");
  });

  it("keeps groups below the pins", () => {
    expect(moved("*a *b c [de]", "de", { group: { groupId }, before: "a" })).toBe("*a *b [de] c");
    expect(moved("*a b c", "bc", { group: { name: "Trip", color: "blue" }, before: "a" })).toBe(
      "*a <bc>",
    );
  });

  it("still lists a pinned tab, and drops a pin it cannot read", () => {
    const items = layout("*a b");
    expect(TabLayoutViewSchema.parse({ revision: 1, items }).items).toEqual(items);
  });
});

describe("organizing the list", () => {
  it("moves tabs and whole groups by their anchors", () => {
    expect(moved("a b [cd] e", "e", { before: "a" })).toBe("e a b [cd]");
    expect(moved("a b [cd] e", "e", { before: "c" })).toBe("a b e [cd]");
    expect(moved("a b [cd] e", "cd", { group: { groupId }, before: "a" })).toBe("[cd] a b e");
    expect(moved("a b [cd] e", "cd", { group: { groupId } })).toBe("a b e [cd]");
    expect(moved("a b [cd] e", "dc", { group: { groupId }, before: "e" })).toBe("a b [dc] e");
    expect(moved("a b [cd] e", "a", { group: { groupId }, before: "d" })).toBe("b [cad] e");
    expect(moved("a [cd] e", "c", { before: "d" })).toBe("a c [d] e");
  });

  it("makes a group where its first tab stood", () => {
    const group = { name: "Trip", color: "blue" } as const;
    expect(moved("a b c d", "db", { group })).toBe("a <db> c");
    expect(moved("a [cd] e", "de", { group })).toBe("a <de> [c]");
    expect(moved("a b c", "ab", { group, before: "c" })).toBe("<ab> c");
  });

  it("refuses a place that is gone or in another group", () => {
    const items = "a b [cd]";
    expect(refusal(() => moved(items, "a", { before: "d" }))).toMatch(/^conflict/);
    expect(refusal(() => moved(items, "a", { group: { groupId }, before: "b" }))).toMatch(
      /^conflict/,
    );
    expect(refusal(() => moved(items, "a", { before: "a" }))).toMatch(/^conflict/);
    expect(refusal(() => moved(items, "a", { before: "z" }))).toMatch(/^conflict/);
    expect(refusal(() => moved(items, "z"))).toMatch(/^not_found/);
    expect(refusal(() => moved(items, "a", { group: { groupId: other } }))).toMatch(/^not_found/);
    expect(refusal(() => moved(items, "aa"))).toMatch(/^bad_request/);
  });
});

describe("a tab joining the layout", () => {
  it("heads the list when a pin opened it, and stands beside any other opener", () => {
    expect(words(withOpenedTab(layout("*a *b c"), tab("n"), tab("a")))).toBe("*a *b n c");
    expect(words(withOpenedTab(layout("*a b c"), tab("n"), tab("b")))).toBe("*a b n c");
    expect(words(withOpenedTab(layout("*a [bc]"), tab("n"), tab("b")))).toBe("*a [bnc]");
    expect(words(withTabAfter(layout("*a *b c"), tab("n"), tab("a")))).toBe("*a *b n c");
    expect(words(withTabAfter(layout("*a b c"), tab("n"), tab("b")))).toBe("*a b n c");
    expect(words(withTabAfter(layout("*a [bc]"), tab("n"), tab("b")))).toBe("*a [bnc]");
    expect(words(withTabAfter(layout("*a b"), tab("n"), tab("z")))).toBe("*a b n");
    expect(words(withTab(layout("*a"), tab("n")))).toBe("*a n");
  });

  it("comes back where it closed, pinned when it was", () => {
    for (const from of ["*a *b *c d", "*a b c", "*a [bcd] e", "a b [cd]"])
      for (const id of tabLayoutIds({ items: layout(from) })) {
        const items = layout(from);
        const position = ClosedPositionSchema.parse(tabPosition(items, id));
        const closed = withoutTabs(items, new Set([id]));
        expect(tabGroupOf({ items: closed }, id)).toBeNull();
        expect(words(withTab(closed, id, position))).toBe(from);
      }
  });

  it("comes back as near as it can once its neighbours have gone", () => {
    const pinned = { groupId: null, beforeTabId: tab("z"), pinned: true } as const;
    expect(words(withTab(layout("*a b"), tab("n"), pinned))).toBe("*a *n b");
    // Its neighbour was unpinned: last of the pins, never past one.
    expect(words(withTab(layout("*a b c"), tab("n"), { ...pinned, beforeTabId: tab("c") }))).toBe(
      "*a *n b c",
    );
    const full = [..."abcdefghijkl"].map((name) => `*${name}`).join(" ");
    expect(words(withTab(layout(`${full} y`), tab("n"), pinned))).toBe(`${full} n y`);
    expect(words(withTab(layout("a [bc]"), tab("n"), { groupId, beforeTabId: tab("z") }))).toBe(
      "a [bcn]",
    );
    expect(words(withTab(layout("a b"), tab("n"), { groupId, beforeTabId: tab("b") }))).toBe(
      "a b n",
    );
  });

  it("leaves a group that loses nothing as it was", () => {
    const items = layout("a [bc]");
    expect(withoutTabs(items, new Set([tab("a")]))[0]).toBe(items[1]);
  });
});

it("knows a layout whose pins do not lead", () => {
  expect(pinsLead(layout("*a *b c [de]"))).toBe(true);
  expect(pinsLead(layout("a b"))).toBe(true);
  expect(pinsLead(layout("a *b"))).toBe(false);
  expect(pinnedTabIds({ items: layout("*a *b c") })).toEqual([tab("a"), tab("b")]);
});
