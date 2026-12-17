import {
  createId,
  guestTabPinWords,
  pinnedTabsFullWords,
  pinnedTabsMax,
  TabSchema,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import type { PlaceOccupant } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import type { HostClient } from "./client.js";
import {
  isTabPinned,
  keepPinnedTab,
  pinRefusal,
  pinState,
  pinTabInput,
  tabTakesPin,
  unpinTabInput,
} from "./tab-pins.js";
import { TabStore } from "./tab-store.js";

/*
 * What every app asks before it offers or sends a pin. What can go wrong: Pin is offered where the
 * Home would refuse it (an older Home, a Guest tab, no place left), or refused where it would not
 * (a tab already pinned, with every place taken); an unpinned tab goes somewhere out of view; a
 * pin says an agent works there while another in it waits for the person; a page that ends by
 * itself takes its pin with it.
 */

const id = (value: string) => value as TabId;
const page = (tabId: string, profile: unknown = { name: "Work" }) =>
  ({ kind: "page", profile, tabId: id(tabId) }) as Pick<Tab, "kind" | "profile" | "tabId">;
const phone = { kind: "phone", tabId: id("phone") } as Pick<Tab, "kind" | "profile" | "tabId">;
const layout = (pins: number, list: readonly string[] = ["a", "b"]): TabLayout => ({
  items: [
    ...Array.from({ length: pins }, (_, at) => ({
      kind: "tab" as const,
      pinned: true as const,
      tabId: id(`pin-${at}`),
    })),
    ...list.map((tabId) => ({ kind: "tab" as const, tabId: id(tabId) })),
  ],
  revision: 1,
});

describe("offering a pin", () => {
  it("offers it for every kind of tab but a Guest one, on a Home that keeps pins", () => {
    const keeps = { tabPinsAvailable: true };
    expect(tabTakesPin(keeps, page("a"))).toBe(true);
    expect(tabTakesPin(keeps, phone)).toBe(true);
    expect(tabTakesPin(keeps, page("a", null))).toBe(false);
    expect(tabTakesPin(keeps, undefined)).toBe(false);
    expect(tabTakesPin({}, page("a"))).toBe(false);
  });

  it("says why not before the Home is asked, in the Home's own words", () => {
    expect(pinRefusal(layout(pinnedTabsMax - 1), page("a"))).toBeNull();
    expect(pinRefusal(layout(pinnedTabsMax), page("a"))).toBe(pinnedTabsFullWords);
    expect(pinRefusal(layout(0), page("a", null))).toBe(guestTabPinWords);
    // Moving a pin among the others needs no further place.
    expect(pinRefusal(layout(pinnedTabsMax), page("pin-3"))).toBeNull();
  });
});

describe("what is sent", () => {
  it("pins last, or before another pin", () => {
    expect(pinTabInput(id("a"))).toEqual({ group: null, pinned: true, tabIds: ["a"] });
    expect(pinTabInput(id("a"), id("pin-0"))).toMatchObject({ beforeTabId: "pin-0" });
  });

  it("unpins to the end of the list that stands beside the pins", () => {
    const grouped: TabLayout = {
      ...layout(2, []),
      items: [
        ...layout(2, []).items,
        {
          kind: "group",
          group: {
            collapsed: false,
            color: "blue",
            groupId: "g" as never,
            name: "Work",
            tabIds: [id("a")],
          },
        },
      ],
    };
    expect(unpinTabInput(layout(2), id("pin-0"), "top")).toMatchObject({
      beforeTabId: "a",
      group: null,
      pinned: false,
    });
    // A group's first tab stands for the group's own place.
    expect(unpinTabInput(grouped, id("pin-0"), "top")).toMatchObject({ beforeTabId: "a" });
    expect(unpinTabInput(layout(2), id("pin-0"), "foot")).not.toHaveProperty("beforeTabId");
    expect(unpinTabInput(layout(2, []), id("pin-0"), "top")).not.toHaveProperty("beforeTabId");
  });

  it("knows a pin from the rest", () => {
    expect(isTabPinned(layout(1), "pin-0")).toBe(true);
    expect(isTabPinned(layout(1), "a")).toBe(false);
  });
});

describe("what a pin says of the agents in it", () => {
  const inIt = (threadId: string, acting = false) =>
    ({ acting, owner: { kind: "task", threadId } }) as unknown as PlaceOccupant;
  const tone = (asking: string) => (threadId: string) =>
    threadId === asking ? ("needs-you" as const) : undefined;

  it("puts the one waiting for the person before any at work", () => {
    expect(pinState([], () => undefined)).toBeNull();
    expect(pinState([inIt("a")], () => undefined)).toBeNull();
    expect(pinState([inIt("a"), inIt("b", true)], () => undefined)).toBe("working");
    expect(pinState([inIt("a"), inIt("b", true)], tone("a"))).toBe("needs-you");
  });
});

describe("a page of this device's that ends by itself", () => {
  const runnerId = createId("runner");
  const local = (pinned: boolean) => {
    const tab = TabSchema.parse({
      ...page("tab_saved"),
      profile: { profileId: createId("browserProfile"), name: "Work" },
      title: "Saved",
      url: "https://saved.test/",
      computer: { computerId: createId("device"), name: "This device" },
      groupId: null,
      state: "open",
      residency: "live",
      openedBy: "person",
      usedBy: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const tabs = new TabStore();
    const items = [
      { kind: "tab" as const, tabId: tab.tabId, ...(pinned && { pinned: true as const }) },
    ];
    tabs.seed({ tabs: [tab], layout: { revision: 1, items }, complete: true });
    // What this device last said of the page while it was drawing it.
    tabs.patchLocalTab(tab.tabId, { url: "https://saved.test/read", loading: true });
    const syncLocalTabs = vi.fn<HostClient["syncLocalTabs"]>(() => Promise.reject(new Error()));
    const client = { getSnapshot: () => ({ tabs }), syncLocalTabs } as unknown as HostClient;
    return { client, syncLocalTabs, tab, tabs };
  };

  it("leaves its pin in place, and tells the Home no page of it is held, where it last was", () => {
    const f = local(true);
    expect(keepPinnedTab(f.client, runnerId, f.tab.tabId)).toBe(true);
    expect(f.tabs.strip.pinned).toEqual([f.tab.tabId]);
    // The Home's own row again: nothing this device said of the page outlives it.
    expect(f.tabs.get(f.tab.tabId)).toEqual(f.tab);
    expect(f.syncLocalTabs).toHaveBeenCalledExactlyOnceWith({
      runnerId,
      tabs: [
        {
          tabId: f.tab.tabId,
          profileId: f.tab.profile!.profileId,
          title: "Saved",
          url: "https://saved.test/read",
        },
      ],
    });
  });

  it("is the caller's to close when its tab is not pinned", () => {
    const f = local(false);
    expect(keepPinnedTab(f.client, runnerId, f.tab.tabId)).toBe(false);
    expect(f.syncLocalTabs).not.toHaveBeenCalled();
  });
});
